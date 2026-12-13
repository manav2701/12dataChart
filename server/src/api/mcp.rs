//! MCP, hand-rolled over Streamable HTTP.
//!
//! Why not the `rmcp` crate: this server never initiates a message, so the
//! whole of the transport it needs is "POST JSON-RPC in, JSON-RPC out". That
//! is the sixty lines below. Taking the crate would mean adopting its macro
//! surface and its own tokio/serde version requirements for no behaviour we
//! do not already have, and the MCP crate ecosystem is still churning its
//! API. The protocol is stable; the libraries are not.
//!
//! Point an agent at `POST /mcp` and it gets five tools. Four read the same
//! bars the chart draws. The fifth draws back.

use crate::config::{from_slug, to_slug};
use crate::engine::annotations::NewAnnotation;
use crate::engine::horizon::{terminal_stats, Condition, Model, Params};
use crate::engine::indicators::Ind;
use crate::engine::store::now_ms;
use crate::engine::view::ViewCmd;
use crate::engine::Hub;
use crate::model::Tf;
use axum::extract::State;
use axum::response::IntoResponse;
use axum::Json;
use serde::Deserialize;
use serde_json::{json, Value};
use std::sync::Arc;

/// The revision we implement. Clients send their own; we answer with ours and
/// they negotiate down, which is what the spec asks for.
const PROTOCOL: &str = "2025-06-18";

#[derive(Deserialize)]
pub struct Rpc {
    #[serde(default)]
    jsonrpc: Option<String>,
    #[serde(default)]
    id: Option<Value>,
    method: String,
    #[serde(default)]
    params: Value,
}

fn ok(id: Option<Value>, result: Value) -> Value {
    json!({ "jsonrpc": "2.0", "id": id, "result": result })
}

fn err(id: Option<Value>, code: i64, msg: &str) -> Value {
    json!({ "jsonrpc": "2.0", "id": id, "error": { "code": code, "message": msg } })
}

/// MCP tool results are content blocks. Text is what an LLM reads; we put the
/// prose first and the JSON after it, because a model that stops reading
/// early should still have the answer.
fn text(s: impl Into<String>) -> Value {
    json!({ "content": [{ "type": "text", "text": s.into() }] })
}

fn tool_error(s: impl Into<String>) -> Value {
    json!({ "content": [{ "type": "text", "text": s.into() }], "isError": true })
}

fn two_part(prose: String, data: &Value) -> Value {
    json!({ "content": [
        { "type": "text", "text": prose },
        { "type": "text", "text": serde_json::to_string_pretty(data).unwrap_or_default() }
    ]})
}

pub async fn handler(State(hub): State<Arc<Hub>>, body: String) -> impl IntoResponse {
    let req: Rpc = match serde_json::from_str(&body) {
        Ok(r) => r,
        Err(e) => return Json(err(None, -32700, &format!("parse error: {e}"))).into_response(),
    };
    if req.jsonrpc.as_deref().is_some_and(|v| v != "2.0") {
        return Json(err(req.id, -32600, "jsonrpc must be \"2.0\"")).into_response();
    }

    // Notifications carry no id and expect no body back.
    if req.id.is_none() && req.method.starts_with("notifications/") {
        return axum::http::StatusCode::ACCEPTED.into_response();
    }

    let id = req.id.clone();
    let out = match req.method.as_str() {
        "initialize" => ok(
            id,
            json!({
                "protocolVersion": PROTOCOL,
                "capabilities": { "tools": { "listChanged": false } },
                "serverInfo": { "name": "horizon", "version": env!("CARGO_PKG_VERSION") },
                "instructions": "Real-time market charts. Call get_state first: it returns \
trend, volatility, momentum, regime, support and resistance, and a one-sentence narrative \
you can quote. Use get_chart when you need the raw candles or an indicator series. Use \
get_forecast for the distribution of where price could go next, with a live \
calibration score for how often that distribution has been right. Use \
annotate to draw your conclusion on the chart the human is watching — it appears on their \
screen immediately. Every number here comes from the same bars that are on that screen."
            }),
        ),
        "ping" => ok(id, json!({})),
        "tools/list" => ok(id, json!({ "tools": tools(&hub) })),
        "tools/call" => {
            let name = req.params.get("name").and_then(Value::as_str).unwrap_or("");
            let args = req.params.get("arguments").cloned().unwrap_or(json!({}));
            match call(&hub, name, &args) {
                Ok(v) => ok(id, v),
                // A tool that fails reports inside the result, not as a
                // protocol error: the model should see the message and retry,
                // not have its request rejected.
                Err(e) => ok(id, tool_error(e)),
            }
        }
        "resources/list" => ok(id, json!({ "resources": [] })),
        "prompts/list" => ok(id, json!({ "prompts": [] })),
        m => err(id, -32601, &format!("unknown method: {m}")),
    };
    Json(out).into_response()
}

fn sym_schema(hub: &Hub) -> Value {
    json!({
        "type": "string",
        "description": "Symbol slug, e.g. BTC-USD.",
        "enum": hub.names.iter().map(|n| to_slug(n)).collect::<Vec<_>>()
    })
}

fn interval_schema() -> Value {
    json!({
        "type": "string",
        "description": "Bar interval. Default 1min.",
        "enum": Tf::ALL.iter().map(|t| t.label()).collect::<Vec<_>>()
    })
}

/// The tool registry.
///
/// Public because the in-app chat agent runs on exactly these definitions,
/// translated to OpenAI function-calling shape. There is one set of tools
/// and three things that call it — MCP clients like Claude Desktop, the
/// chat panel in the page, and anything speaking plain HTTP — rather than a
/// chatbot with its own private idea of what the chart can do.
pub(crate) fn tools(hub: &Hub) -> Vec<Value> {
    vec![
        json!({
            "name": "list_symbols",
            "description": "What this server covers: symbols, their last price, and how much history is loaded per interval. Call this if you are unsure what a symbol is called.",
            "inputSchema": { "type": "object", "properties": {} }
        }),
        json!({
            "name": "get_state",
            "description": "The state of one market in one object: trend direction and strength, volatility with its percentile and whether it is expanding, RSI, regime, percentage change over 1h/4h/24h/7d, the window's high-low range and where price sits in it, support and resistance with touch counts, and a `narrative` field that says all of it in one English sentence. Start here. Windows there is not enough history for are omitted rather than estimated.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "symbol": sym_schema(hub),
                    "interval": interval_schema(),
                    "lookback": { "type": "integer", "minimum": 30, "maximum": 5000,
                                  "description": "Bars to analyse. Default 500. More history means slower-moving conclusions." }
                },
                "required": ["symbol"]
            }
        }),
        json!({
            "name": "get_chart",
            "description": "Raw OHLCV candles, oldest first, with optional indicator series aligned index-for-index. Ask for this when you need the numbers themselves rather than a summary. Indicator names: ema<n>, sma<n>, rsi<n>, atr<n>, bb<n>_<k>, macd<f>_<s>_<g>, vwap.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "symbol": sym_schema(hub),
                    "interval": interval_schema(),
                    "limit": { "type": "integer", "minimum": 1, "maximum": 1000,
                               "description": "Most recent N bars. Default 120. Keep it small: you are reading these, not drawing them." },
                    "indicators": { "type": "string", "description": "Comma-separated, e.g. \"ema20,ema50,rsi14\"." }
                },
                "required": ["symbol"]
            }
        }),
        json!({
            "name": "interpret",
            "description": "CALL THIS FIRST whenever someone describes what they want without naming it -- 'is it overbought', 'where might it bounce back to', 'the level it keeps hitting', 'what did people actually pay', 'where is it going'. It returns the name of the tool or indicator they almost certainly mean, a one-sentence plain-English explanation of it, and the exact question to put back to them. Say what it returns and WAIT for their answer; do not apply anything in the same turn. It changes nothing on its own. Do not call it when they already used the right word -- someone who says 'add RSI' wants the RSI, not a lesson.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "phrase": { "type": "string",
                                "description": "What they said, in their own words." }
                },
                "required": ["phrase"]
            }
        }),
        json!({
            "name": "get_levels",
            "description": "Support and resistance derived from swing pivots, clustered by a volatility-scaled tolerance, with touch counts, recency and distance from spot. Nearest levels first.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "symbol": sym_schema(hub),
                    "interval": interval_schema(),
                    "lookback": { "type": "integer", "minimum": 30, "maximum": 5000 }
                },
                "required": ["symbol"]
            }
        }),
        json!({
            "name": "get_forecast",
            "description": "The distribution of where price could go over the next N bars, from a filtered historical simulation over this instrument's own recent returns. Returns quantile bands, the terminal distribution, the probability of finishing above the current price, the drivers behind the shape, and a calibration block saying how often this model's 80% band has actually contained the realised price. It is a spread of outcomes consistent with recent behaviour, not a prediction of direction; zero drift is imposed by construction. Optionally pass a scenario (touches_above, stays_below, and so on) to get its probability and the distribution conditional on it — this filters the paths already simulated, so it is an exact conditional, not a re-run.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "symbol": sym_schema(hub),
                    "interval": interval_schema(),
                    "steps": { "type": "integer", "minimum": 5, "maximum": 240,
                               "description": "Bars ahead. Default 60." },
                    "model": { "type": "string", "enum": ["filtered_bootstrap", "block_bootstrap", "gbm_ewma"],
                               "description": "Default filtered_bootstrap (historical residuals rescaled to current volatility). block_bootstrap is the unfiltered version, gbm_ewma the thin-tailed normal comparison." },
                    "touches_above": { "type": "number", "description": "Scenario: price reaches this level at any point." },
                    "touches_below": { "type": "number" },
                    "stays_above": { "type": "number", "description": "Scenario: price never goes below this level." },
                    "stays_below": { "type": "number" },
                    "ends_above": { "type": "number", "description": "Scenario: price finishes above this level." },
                    "ends_below": { "type": "number" },
                    "within": { "type": "integer", "description": "Bars the scenario must hold within. Defaults to the full horizon." }
                },
                "required": ["symbol"]
            }
        }),
        json!({
            "name": "set_view",
            "description": "Change what the human is looking at: symbol, interval, chart type, indicators, drawings, the span of history on screen, and the forecast. Every field is optional — send only what should change. The chart updates live for everyone watching that symbol. Use this whenever the person asks to see something, rather than describing what they would see.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "symbol": sym_schema(hub),
                    "interval": interval_schema(),
                    "indicators": {
                        "type": "array",
                        "items": { "type": "string" },
                        "description": "Replace the whole indicator set. Grammar: ema20, sma50, rsi14, atr14, bb20_2 (Bollinger, 20-period 2-sigma), macd12_26_9, vwap. An empty array clears them."
                    },
                    "add": {
                        "type": "array",
                        "items": { "type": "string" },
                        "description": "Add these to whatever is already shown, same grammar as `indicators`."
                    },
                    "remove": { "type": "array", "items": { "type": "string" } },
                    "last_ms": {
                        "type": "integer",
                        "description": "Show the most recent N milliseconds of history. Prefer this over from/to: 7200000 is 'the last two hours'."
                    },
                    "from": { "type": "integer", "description": "Window start, epoch milliseconds." },
                    "to": { "type": "integer", "description": "Window end, epoch milliseconds." },
                    "reset": { "type": "boolean", "description": "Snap back to the live edge at the default zoom." },
                    "horizon": {
                        "type": "object",
                        "description": "The forward forecast cloud.",
                        "properties": {
                            "on": { "type": "boolean" },
                            "steps": { "type": "integer", "minimum": 5, "maximum": 480 },
                            "model": { "type": "string", "enum": ["filtered_bootstrap", "block_bootstrap", "gbm_ewma"] },
                            "touches_above": { "type": "number", "description": "Condition the cloud on price reaching this level or higher." },
                            "touches_below": { "type": "number" },
                            "clear_condition": { "type": "boolean" }
                        }
                    },
                    "chart_type": {
                        "type": "string",
                        "description": "How the bars are drawn. 'a line chart' is 'line'; 'bars' is 'bar'; 'Heikin Ashi' is 'heikinAshi'.",
                        "enum": [
                            "candlestick", "line", "area", "bar", "heikinAshi", "hollowCandle",
                            "baseline", "renko", "lineBreak", "kagi", "pointAndFigure", "rangeBars",
                            "volumeCandles", "hlcArea", "stepLine", "lineWithMarkers", "equivolume",
                            "hiLo", "columns", "hlcBars", "dots", "stepArea", "spline",
                            "smoothedHeikinAshi", "footprint"
                        ]
                    },
                    "draw": {
                        "type": "array",
                        "description": "Draw on the chart. Give the tool and, when the person named one, a time window; leave the prices out and the chart anchors them to the swing high and low it finds there, which is what someone means by 'a fib from Monday to Tuesday'.",
                        "items": {
                            "type": "object",
                            "properties": {
                                "tool": {
                                    "type": "string",
                                    "enum": [
                                        "fibRetracement", "fibExtension", "trendLine", "ray",
                                        "horizontalLine", "horizontalRay", "verticalLine",
                                        "rectangle", "ellipse", "triangle", "arrow", "callout",
                                        "parallelChannel", "regressionChannel", "pitchfork",
                                        "longPosition", "shortPosition", "riskReward",
                                        "measure", "priceRange", "dateRange", "gannFan"
                                    ]
                                },
                                "from_t": { "type": "integer", "description": "Epoch MILLISECONDS. OMIT THIS unless the person named a time ('from 9pm', 'since Monday'). Leave it out and the chart anchors to the swing high and low of what is currently on screen, which is what people mean. Never invent or estimate a timestamp: a guess outside the loaded range draws nothing." },
                                "to_t": { "type": "integer", "description": "Epoch milliseconds, end of the window. Same rule as from_t: omit it unless they named a time." },
                                "from_price": { "type": "number" },
                                "to_price": { "type": "number" },
                                "text": { "type": "string" }
                            },
                            "required": ["tool"]
                        }
                    },
                    "note": { "type": "string", "description": "One short line shown on the chart saying what you changed and why." }
                }
            }
        }),
        json!({
            "name": "annotate",
            "description": "Draw on the chart the human is watching. Your mark, your text and your name appear on their screen immediately, pinned to the time and price you give. Use it to show where you saw something rather than only describing it. Keep text under about 20 words.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "symbol": sym_schema(hub),
                    "interval": interval_schema(),
                    "shape": { "type": "string", "enum": ["marker", "level", "zone", "trend", "note"],
                               "description": "marker: a point. level: a horizontal line at `price`. zone: a box, needs t2 and price2. trend: a line between two points, needs t2 and price2. note: text with no mark." },
                    "t": { "type": "integer", "description": "Unix milliseconds. Use a bar timestamp from get_chart so it lands on a bar." },
                    "price": { "type": "number" },
                    "t2": { "type": "integer" },
                    "price2": { "type": "number" },
                    "text": { "type": "string", "maxLength": 280 },
                    "author": { "type": "string", "description": "Your name, so the human knows who drew it." },
                    "tone": { "type": "string", "enum": ["bull", "bear", "info"] },
                    "confidence": { "type": "number", "minimum": 0, "maximum": 1 }
                },
                "required": ["symbol", "shape", "t", "price", "text"]
            }
        }),
    ]
}

fn arg_sym(hub: &Hub, args: &Value) -> Result<(u16, String), String> {
    let raw = args
        .get("symbol")
        .and_then(Value::as_str)
        .ok_or_else(|| "missing required argument: symbol".to_string())?;
    let name = from_slug(raw);
    hub.id_of(&name).map(|id| (id, name)).ok_or_else(|| {
        format!(
            "unknown symbol \"{raw}\". Available: {}",
            hub.names.iter().map(|n| to_slug(n)).collect::<Vec<_>>().join(", ")
        )
    })
}

fn arg_tf(args: &Value) -> Tf {
    args.get("interval").and_then(Value::as_str).and_then(Tf::parse).unwrap_or(Tf::M1)
}

fn arg_usize(args: &Value, key: &str, default: usize, lo: usize, hi: usize) -> usize {
    args.get(key).and_then(Value::as_u64).map(|v| v as usize).unwrap_or(default).clamp(lo, hi)
}

pub(crate) fn call(hub: &Hub, name: &str, args: &Value) -> Result<Value, String> {
    match name {
        "list_symbols" => {
            let list: Vec<Value> = hub
                .names
                .iter()
                .enumerate()
                .map(|(i, n)| {
                    let s = hub.stores[i].read();
                    json!({
                        "symbol": n,
                        "slug": to_slug(n),
                        "price": s.agg.last_price,
                        "as_of": s.agg.last_ts,
                        "bars_1min": s.agg.ring(Tf::M1).len(),
                    })
                })
                .collect();
            let prose = hub
                .names
                .iter()
                .enumerate()
                .map(|(i, n)| format!("{} at {}", n, hub.stores[i].read().agg.last_price))
                .collect::<Vec<_>>()
                .join(", ");
            Ok(two_part(
                format!("{} symbols: {prose}.", hub.names.len()),
                &json!({ "symbols": list, "intervals": Tf::ALL.iter().map(|t| t.label()).collect::<Vec<_>>() }),
            ))
        }

        "get_state" => {
            let (id, _) = arg_sym(hub, args)?;
            let tf = arg_tf(args);
            let lookback = arg_usize(args, "lookback", 500, 30, 5000);
            match hub.state(id, tf, lookback) {
                Some(s) => {
                    let prose = s.narrative.clone();
                    let data = serde_json::to_value(&s).map_err(|e| e.to_string())?;
                    Ok(two_part(prose, &data))
                }
                None => Err(format!(
                    "not enough {} history for {} yet: {} bars loaded, 30 needed. Try a shorter interval.",
                    tf.label(),
                    hub.name_of(id),
                    hub.stores[id as usize].read().agg.ring(tf).len()
                )),
            }
        }

        "get_chart" => {
            let (id, name) = arg_sym(hub, args)?;
            let tf = arg_tf(args);
            let limit = arg_usize(args, "limit", 120, 1, 1000);
            let specs = args
                .get("indicators")
                .and_then(Value::as_str)
                .map(Ind::parse_list)
                .unwrap_or_default();
            let warmup = specs.iter().map(|s| s.warmup(tf)).max().unwrap_or(0);
            let fetch = limit + warmup;
            let all = hub.tail(id, tf, fetch);
            if all.is_empty() {
                return Err(format!("no {} bars for {name} yet", tf.label()));
            }
            let cut = all.len().saturating_sub(limit);
            let inds: Vec<Value> = specs
                .iter()
                .flat_map(|s| s.compute(&all))
                .map(|l| {
                    json!({
                        "name": l.name,
                        "latest": l.values.last().copied(),
                        "values": &l.values[cut.min(l.values.len())..],
                    })
                })
                .collect();
            let bars = &all[cut..];
            let candles: Vec<Value> = bars
                .iter()
                .map(|b| json!([b.t, b.o, b.h, b.l, b.c, b.v]))
                .collect();
            let first = bars.first().map(|b| b.t).unwrap_or(0);
            let last = bars.last().map(|b| b.t).unwrap_or(0);
            let prose = format!(
                "{name} {} — {} bars from {first} to {last}. Candles are [t, open, high, low, close, volume], \
oldest first, t in unix milliseconds. Latest close {}.",
                tf.label(),
                bars.len(),
                bars.last().map(|b| b.c).unwrap_or(f64::NAN)
            );
            Ok(two_part(
                prose,
                &json!({
                    "symbol": name, "interval": tf.label(),
                    "columns": ["t", "o", "h", "l", "c", "v"],
                    "candles": candles,
                    "indicators": inds,
                }),
            ))
        }

        "get_levels" => {
            let (id, name) = arg_sym(hub, args)?;
            let tf = arg_tf(args);
            let lookback = arg_usize(args, "lookback", 1000, 30, 5000);
            let bars = hub.tail(id, tf, lookback);
            let ls = crate::engine::levels::levels(&bars, 12);
            if ls.is_empty() {
                return Err(format!(
                    "no swing pivots found for {name} on the {} over {} bars — try a longer lookback or a higher interval",
                    tf.label(), bars.len()
                ));
            }
            let prose = ls
                .iter()
                .take(5)
                .map(|l| {
                    format!(
                        "{} at {:.4} ({:+.2}%, {} touches, strength {:.2})",
                        l.kind, l.price, l.distance_pct, l.touches, l.strength
                    )
                })
                .collect::<Vec<_>>()
                .join("; ");
            Ok(two_part(
                format!("{name} {} levels — {prose}.", tf.label()),
                &json!({ "symbol": name, "interval": tf.label(),
                         "price": bars.last().map(|b| b.c), "levels": ls }),
            ))
        }

        "get_forecast" => {
            let (id, name) = arg_sym(hub, args)?;
            let tf = arg_tf(args);
            let p = Params {
                steps: arg_usize(args, "steps", 60, 5, 240),
                model: args
                    .get("model")
                    .and_then(Value::as_str)
                    .and_then(Model::parse)
                    .unwrap_or(Model::FilteredBootstrap),
                ..Params::default()
            };
            let cond: Condition =
                serde_json::from_value(args.clone()).unwrap_or_default();
            let bars = hub.tail(id, tf, p.lookback + 2);
            let f = hub.horizon[id as usize]
                .forecast(
                    &bars,
                    tf,
                    p,
                    hub.horizon_seed(id),
                    now_ms(),
                    // No density grid: a 60x192 float grid is tens of
                    // kilobytes of JSON that a language model cannot use.
                    // The browser asks for it; an agent never should.
                    0,
                    if cond.is_empty() { None } else { Some(cond) },
                )
                .ok_or_else(|| {
                    format!(
                        "not enough {} history for {name} to forecast: {} bars, 60 needed",
                        tf.label(),
                        bars.len()
                    )
                })?;

            let prose = crate::api::horizon::narrate(&name, &f);
            let last = p.steps - 1;
            let q = |i: usize| f.quantiles.get(i).map(|v| v[last]);
            let (mean, sd, p05, p95) = terminal_stats(&f.terminal_sorted);
            let data = json!({
                "symbol": name,
                "interval": tf.label(),
                "origin": f.origin,
                "origin_t": f.origin_t,
                "steps": p.steps,
                "horizon_ends_at": f.origin_t + p.steps as i64 * tf.ms(),
                "model": f.params.model,
                "n_paths": f.n_paths,
                // The terminal cross-section, which is what a model can
                // actually reason about. The full bands are on
                // GET /v1/horizon if something needs to draw them.
                "terminal": {
                    "p10": q(0), "p25": q(1), "p50": q(2), "p75": q(3), "p90": q(4),
                    "mean": mean, "sd": sd, "p05": p05, "p95": p95,
                    "prob_above_origin": if f.terminal_sorted.is_empty() { None } else {
                        Some((f.terminal_sorted.iter().filter(|x| **x > f.origin).count() as f64
                            / f.terminal_sorted.len() as f64 * 1000.0).round() / 1000.0)
                    },
                },
                "condition": f.condition.as_ref().map(|c| json!({
                    "description": c.description,
                    "probability": c.probability,
                    "matched_paths": c.matched,
                    "total_paths": c.total,
                })),
                "calibration": f.calibration,
                "drivers": crate::api::horizon::drivers_for(hub, id, &f),
            });
            Ok(two_part(prose, &data))
        }

        "interpret" => {
            let phrase = args.get("phrase").and_then(|v| v.as_str()).unwrap_or("");
            match crate::engine::teach::suggest(phrase) {
                Some(o) => Ok(text(format!(
                    "Say this, then wait for their answer: \"{}\"\n\n\
                     If they say yes, {}",
                    o.reply,
                    match (&o.cmd, o.goto) {
                        (_, Some(g)) => format!("send them to {g}."),
                        (Some(c), _) => format!(
                            "call set_view with {}.",
                            serde_json::to_string(c).unwrap_or_default()
                        ),
                        _ => "there is nothing to do.".to_string(),
                    }
                ))),
                None => Ok(text(
                    "No confident reading of that. Ask them what they would like to see, \
                     in your own words, rather than guessing."
                        .to_string(),
                )),
            }
        }
        "set_view" => {
            let (id, name) = arg_sym(hub, args)?;
            let mut cmd: ViewCmd = serde_json::from_value(args.clone())
                .map_err(|e| format!("could not read that view command: {e}"))?;
            // `symbol` arrives as a slug and leaves as a display name, so
            // the browser does not have to know about slugs -- but only
            // when the caller actually named one. Filling in the default
            // would make every "set the chart type" call also yank each
            // open chart back to the first symbol.
            if args.get("symbol").is_some() {
                cmd.symbol = Some(name.clone());
            }
            cmd.sanitise();
            hub.push_view(id, &cmd)?;
            Ok(text(format!(
                "Done — {} is now showing {}. The change is live on every chart open on that symbol.",
                name,
                cmd.summary()
            )))
        }

        "annotate" => {
            let (id, name) = arg_sym(hub, args)?;
            let mut body: NewAnnotation =
                serde_json::from_value(args.clone()).map_err(|e| format!("invalid arguments: {e}"))?;
            body.symbol = name.clone();
            let a = hub.annotate(id, body).map_err(|e| e.to_string())?;
            Ok(text(format!(
                "Drawn on {name}: {:?} \"{}\" at price {} / t {} by {}. It is on the human's screen now (annotation id {}).",
                a.shape, a.text, a.price, a.t, a.author, a.id
            )))
        }

        other => Err(format!(
            "unknown tool \"{other}\". Available: list_symbols, get_state, get_chart, get_levels, get_forecast, annotate."
        )),
    }
}
