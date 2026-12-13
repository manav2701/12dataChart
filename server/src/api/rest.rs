use crate::config::{from_slug, to_slug};
use crate::engine::annotations::NewAnnotation;
use crate::engine::indicators::Ind;
use crate::engine::Hub;
use crate::model::Tf;
use axum::extract::{Path, Query, State};
use axum::http::{header, StatusCode};
use axum::response::IntoResponse;
use axum::Json;
use serde::Deserialize;
use serde_json::json;
use std::sync::Arc;

#[derive(Deserialize)]
pub struct ChartQuery {
    #[serde(default)]
    pub interval: Option<String>,
    #[serde(default)]
    pub limit: Option<usize>,
    /// Comma-separated, e.g. `ema20,ema50,rsi14,vwap`.
    #[serde(default)]
    pub indicators: Option<String>,
    /// Unix ms. Only bars older than this, for scrolling back through
    /// history. Absent means the newest bars.
    #[serde(default)]
    pub before: Option<i64>,
}

#[derive(Deserialize)]
pub struct StateQuery {
    #[serde(default)]
    pub interval: Option<String>,
    /// How many bars to analyse. More history, slower-moving conclusions.
    #[serde(default)]
    pub lookback: Option<usize>,
}

/// Latency and throughput from the running process.
///
/// Served as part of the API rather than hidden behind a flag: the claim
/// this project makes is about speed, and a claim about speed should be
/// checkable by whoever is reading it, including an agent.
pub async fn metrics(State(hub): State<Arc<Hub>>) -> impl IntoResponse {
    let mut m = hub.metrics.snapshot();
    let (late, dropped) = hub.correction_counts();
    if let Some(c) = m.get_mut("counters").and_then(|v| v.as_object_mut()) {
        c.insert("late_ticks_corrected".into(), json!(late));
        c.insert("ticks_too_old_to_place".into(), json!(dropped));
    }
    Json(m)
}

/// What chaos is doing, or did.
pub async fn chaos_get(State(hub): State<Arc<Hub>>) -> impl IntoResponse {
    Json(hub.chaos.snapshot(crate::engine::store::now_ms()))
}

#[derive(serde::Deserialize, Default)]
#[serde(default)]
pub struct ChaosReq {
    /// Percent of frames to discard on the way to each browser.
    pub drop_pct: u32,
    /// Percent to send twice.
    pub dup_pct: u32,
    /// Percent to hold back so the next frame overtakes them.
    pub reorder_pct: u32,
    /// Freeze each socket this long, once.
    pub stall_ms: u32,
    /// Cut every open socket, once.
    pub disconnect: bool,
    /// How long the settings live. Defaults to thirty seconds and is
    /// capped at five minutes; there is no way to leave this on.
    pub window_ms: Option<i64>,
    /// Turn everything off now.
    pub calm: bool,
}

/// Break the feed on purpose.
///
/// Damage is applied where frames leave for a browser, never to the
/// rings. The server keeps the correct bars throughout, so a client that
/// spots a gap and asks again gets the truth -- which is exactly what
/// recovery from a real outage looks like, and the reason this proves
/// anything at all.
pub async fn chaos_set(
    State(hub): State<Arc<Hub>>,
    Json(req): Json<ChaosReq>,
) -> impl IntoResponse {
    let now = crate::engine::store::now_ms();

    if req.calm {
        hub.chaos.calm();
        return Json(json!({
            "ok": true,
            "note": "chaos off; counters kept",
            "state": hub.chaos.snapshot(now),
        }));
    }

    let window = req.window_ms.unwrap_or(crate::engine::chaos::DEFAULT_WINDOW_MS);
    hub.chaos.arm(
        req.drop_pct,
        req.dup_pct,
        req.reorder_pct,
        req.stall_ms,
        window,
        now,
    );
    if req.disconnect {
        hub.chaos.cut_sockets();
    }

    Json(json!({
        "ok": true,
        "note": "the store is untouched; only the wire is damaged",
        "state": hub.chaos.snapshot(now),
    }))
}

/// Zero the counters and start measuring from now.
pub async fn metrics_reset(State(hub): State<Arc<Hub>>) -> impl IntoResponse {
    hub.metrics.reset();
    Json(json!({ "ok": true, "note": "counters cleared; measuring from now" }))
}

fn not_found(name: &str, hub: &Hub) -> axum::response::Response {
    (
        StatusCode::NOT_FOUND,
        Json(json!({
            "error": "unknown symbol",
            "requested": name,
            "available": hub.names.iter().map(|n| to_slug(n)).collect::<Vec<_>>(),
        })),
    )
        .into_response()
}

fn resolve(hub: &Hub, slug: &str) -> Result<(u16, String), axum::response::Response> {
    let name = from_slug(slug);
    match hub.id_of(&name) {
        Some(id) => Ok((id, name)),
        None => Err(not_found(&name, hub)),
    }
}

pub async fn health(State(hub): State<Arc<Hub>>) -> impl IntoResponse {
    Json(json!({
        "ok": true,
        "service": "horizon",
        "version": env!("CARGO_PKG_VERSION"),
        "symbols": hub.names.len(),
        "now": crate::engine::store::now_ms(),
    }))
}

pub async fn symbols(State(hub): State<Arc<Hub>>) -> impl IntoResponse {
    let list: Vec<_> = hub
        .names
        .iter()
        .enumerate()
        .map(|(i, n)| {
            let s = hub.stores[i].read();
            json!({
                "id": i,
                "symbol": n,
                "slug": to_slug(n),
                "price": s.agg.last_price,
                "as_of": s.agg.last_ts,
                "bars": Tf::ALL.iter().map(|tf| (tf.label(), s.agg.ring(*tf).len()))
                    .collect::<std::collections::BTreeMap<_, _>>(),
            })
        })
        .collect();
    Json(json!({
        "symbols": list,
        "intervals": Tf::ALL.iter().map(|t| t.label()).collect::<Vec<_>>(),
    }))
}

pub async fn chart(
    State(hub): State<Arc<Hub>>,
    Path(slug): Path<String>,
    Query(q): Query<ChartQuery>,
) -> impl IntoResponse {
    let (id, name) = match resolve(&hub, &slug) {
        Ok(v) => v,
        Err(r) => return r,
    };
    let tf = q.interval.as_deref().and_then(Tf::parse).unwrap_or(Tf::M1);
    let limit = q.limit.unwrap_or(500).clamp(1, 5000);

    let specs = q.indicators.as_deref().map(Ind::parse_list).unwrap_or_default();
    // Each indicator says how much history it needs behind the window; pull
    // the deepest. Without this an EMA50 is null for half the chart, and a
    // VWAP anchors to the wrong place entirely.
    let warmup = specs.iter().map(|s| s.warmup(tf)).max().unwrap_or(0);
    let fetch = limit + warmup;
    // Paging back needs the window to END at `before`, not at the live edge.
    let all = match q.before {
        Some(t) => hub.before(id, tf, t, fetch),
        None => hub.tail(id, tf, fetch),
    };
    let cut = all.len().saturating_sub(limit);

    let indicators: Vec<_> = specs
        .iter()
        .flat_map(|s| s.compute(&all))
        .map(|l| {
            json!({
                "name": l.name,
                "pane": l.pane,
                // Trim the warmup region off the front so every series lines
                // up index-for-index with `candles`.
                "values": &l.values[cut.min(l.values.len())..],
            })
        })
        .collect();

    let bars = &all[cut..];
    let candles: Vec<_> = bars
        .iter()
        .map(|b| json!({ "t": b.t, "o": b.o, "h": b.h, "l": b.l, "c": b.c, "v": b.v }))
        .collect();

    Json(json!({
        "meta": {
            "symbol": name,
            "slug": slug,
            "interval": tf.label(),
            "bars": candles.len(),
            "available": hub.stores[id as usize].read().agg.ring(tf).len(),
            "first": bars.first().map(|b| b.t),
            "last": bars.last().map(|b| b.t),
        },
        "candles": candles,
        "indicators": indicators,
    }))
    .into_response()
}

pub async fn chart_state(
    State(hub): State<Arc<Hub>>,
    Path(slug): Path<String>,
    Query(q): Query<StateQuery>,
) -> impl IntoResponse {
    let (id, name) = match resolve(&hub, &slug) {
        Ok(v) => v,
        Err(r) => return r,
    };
    let tf = q.interval.as_deref().and_then(Tf::parse).unwrap_or(Tf::M1);
    let lookback = q.lookback.unwrap_or(500).clamp(30, 5000);

    match hub.state(id, tf, lookback) {
        Some(s) => Json(s).into_response(),
        None => (
            StatusCode::SERVICE_UNAVAILABLE,
            Json(json!({
                "error": "not enough history yet",
                "symbol": name,
                "interval": tf.label(),
                "have": hub.stores[id as usize].read().agg.ring(tf).len(),
                "need": 30,
            })),
        )
            .into_response(),
    }
}

pub async fn list_annotations(
    State(hub): State<Arc<Hub>>,
    Path(slug): Path<String>,
) -> impl IntoResponse {
    match resolve(&hub, &slug) {
        Ok((id, name)) => {
            Json(json!({ "symbol": name, "annotations": hub.annotations(id) })).into_response()
        }
        Err(r) => r,
    }
}

pub async fn post_annotation(
    State(hub): State<Arc<Hub>>,
    Json(mut body): Json<NewAnnotation>,
) -> impl IntoResponse {
    let name = from_slug(&body.symbol);
    let Some(id) = hub.id_of(&name) else {
        return not_found(&name, &hub);
    };
    body.symbol = name;
    match hub.annotate(id, body) {
        Ok(a) => (StatusCode::CREATED, Json(json!({ "ok": true, "annotation": a }))).into_response(),
        Err(e) => {
            (StatusCode::BAD_REQUEST, Json(json!({ "error": e }))).into_response()
        }
    }
}

pub async fn clear_annotations(
    State(hub): State<Arc<Hub>>,
    Path(slug): Path<String>,
) -> impl IntoResponse {
    match resolve(&hub, &slug) {
        Ok((id, _)) => {
            let n = hub.anno.write().clear(id);
            Json(json!({ "ok": true, "removed": n })).into_response()
        }
        Err(r) => r,
    }
}

/// Retract one annotation. An agent that changes its mind should be able to
/// take its mark off the human's screen without clearing everyone else's.
pub async fn delete_annotation(
    State(hub): State<Arc<Hub>>,
    Path((slug, id)): Path<(String, u64)>,
) -> impl IntoResponse {
    match resolve(&hub, &slug) {
        Ok((sym, _)) => {
            if hub.anno.write().remove(sym, id) {
                Json(json!({ "ok": true, "removed": id })).into_response()
            } else {
                (StatusCode::NOT_FOUND, Json(json!({ "error": "no such annotation", "id": id })))
                    .into_response()
            }
        }
        Err(r) => r,
    }
}

/// A plain-text front door for agents. An LLM handed a bare base URL will
/// look here before it looks at an OpenAPI document, and this costs a
/// fraction of the tokens.
pub async fn llms_txt(State(hub): State<Arc<Hub>>) -> impl IntoResponse {
    let syms = hub.names.iter().map(|n| to_slug(n)).collect::<Vec<_>>().join(", ");
    let body = format!(
        "# Horizon

Real-time market charts for people and agents. The same bars that are drawn
on screen are the bars served here, so anything you report from this API is
something the human looking at the chart can see.

Symbols (use the slug, `/` becomes `-`): {syms}
Intervals: 1s, 5s, 1min, 5min, 15min, 1h, 1day

## Start here

GET /v1/symbols
    What exists, the last price of each, and how much history is loaded.

GET /v1/chart/{{symbol}}/state?interval=1h&lookback=500
    Read this first. One JSON object: trend direction and strength,
    volatility with its percentile, RSI, regime, changes over 1h/4h/24h/7d,
    the window's range, support and resistance with touch counts, and a
    `narrative` field that states all of it in one English sentence you can
    quote. Windows we do not hold enough history for are omitted rather
    than estimated.

GET /v1/chart/{{symbol}}?interval=1min&limit=500&indicators=ema20,ema50,rsi14,vwap
    OHLCV candles, oldest first, plus any indicators you ask for.
    Indicator names: ema<n>, sma<n>, rsi<n>, atr<n>, bb<n>_<k>,
    macd<f>_<s>_<g>, vwap. Warmup values are null; the arrays are aligned
    index-for-index with `candles`.

GET /v1/stream/{{symbol}}?interval=1min
    Server-sent events: `bar` on every update, `close` when a bar completes,
    `annotation` when anyone draws. Use this instead of polling.

POST /v1/annotations
    Draw on the chart the human is watching. Body:
    {{\"symbol\":\"BTC-USD\",\"interval\":\"1min\",\"shape\":\"marker\",
      \"t\":<ms>,\"price\":<number>,\"text\":\"...\",\"author\":\"your-name\",
      \"tone\":\"bull|bear|info\",\"confidence\":0.0-1.0}}
    Shapes: marker, level, zone, trend, note. zone and trend also need
    `t2` and `price2`. Your annotation appears on screen immediately.

## MCP

POST /mcp speaks JSON-RPC 2.0 (Streamable HTTP transport). Tools:
list_symbols, get_state, get_chart, get_levels, annotate.

## Rules of the house

Timestamps are unix milliseconds, UTC. Candles are oldest-first. Prices are
numbers, not strings. A field we cannot compute honestly is null or absent —
never a guess. If you need to know how fresh a reading is, every response
carries the timestamp of the bar it came from.
"
    );
    ([(header::CONTENT_TYPE, "text/plain; charset=utf-8")], body)
}

/// Hand-written, and deliberately only as long as it needs to be: the
/// endpoints it documents are the ones an agent calls, and a derived document
/// would have cost an hour of build-time plumbing to say the same thing.
pub async fn openapi(State(hub): State<Arc<Hub>>) -> impl IntoResponse {
    let slugs: Vec<String> = hub.names.iter().map(|n| to_slug(n)).collect();
    let intervals: Vec<&str> = Tf::ALL.iter().map(|t| t.label()).collect();
    let sym_param = json!({
        "name": "symbol", "in": "path", "required": true,
        "description": "Symbol slug; `/` is written as `-`, e.g. BTC-USD.",
        "schema": { "type": "string", "enum": slugs }
    });
    let interval_param = json!({
        "name": "interval", "in": "query", "required": false,
        "schema": { "type": "string", "enum": intervals, "default": "1min" }
    });

    Json(json!({
      "openapi": "3.1.0",
      "info": {
        "title": "Horizon",
        "version": env!("CARGO_PKG_VERSION"),
        "description": "Real-time market charts for people and agents. The chart and the API read the same bars.",
      },
      "paths": {
        "/v1/symbols": { "get": {
          "operationId": "listSymbols",
          "summary": "Symbols, last prices and how much history is loaded.",
          "responses": { "200": { "description": "OK" } }
        }},
        "/v1/chart/{symbol}": { "get": {
          "operationId": "getChart",
          "summary": "OHLCV candles, oldest first, with optional indicators.",
          "parameters": [
            sym_param, interval_param,
            { "name": "limit", "in": "query",
              "schema": { "type": "integer", "minimum": 1, "maximum": 5000, "default": 500 } },
            { "name": "indicators", "in": "query",
              "description": "Comma-separated: ema<n>, sma<n>, rsi<n>, atr<n>, bb<n>_<k>, macd<f>_<s>_<g>, vwap.",
              "example": "ema20,ema50,rsi14,vwap",
              "schema": { "type": "string" } }
          ],
          "responses": { "200": { "description": "OK" }, "404": { "description": "Unknown symbol" } }
        }},
        "/v1/chart/{symbol}/state": { "get": {
          "operationId": "getState",
          "summary": "Trend, volatility, momentum, regime, levels and a one-sentence narrative.",
          "parameters": [ sym_param, interval_param,
            { "name": "lookback", "in": "query",
              "schema": { "type": "integer", "minimum": 30, "maximum": 5000, "default": 500 } } ],
          "responses": { "200": { "description": "OK" },
                         "503": { "description": "Not enough history yet" } }
        }},
        "/v1/chart/{symbol}/levels": { "get": {
          "operationId": "getLevels",
          "summary": "Support and resistance from swing pivots, with touch counts.",
          "parameters": [ sym_param, interval_param ],
          "responses": { "200": { "description": "OK" } }
        }},
        "/v1/stream/{symbol}": { "get": {
          "operationId": "streamSymbol",
          "summary": "Server-sent events: bar, close, annotation.",
          "parameters": [ sym_param, interval_param ],
          "responses": { "200": { "description": "text/event-stream" } }
        }},
        "/v1/events": { "get": {
          "operationId": "streamEvents",
          "summary": "Server-sent events for every symbol: bar closes and annotations.",
          "responses": { "200": { "description": "text/event-stream" } }
        }},
        "/v1/annotations": { "post": {
          "operationId": "annotate",
          "summary": "Draw on the chart the human is watching.",
          "requestBody": { "required": true, "content": { "application/json": { "schema": {
            "type": "object",
            "required": ["symbol", "shape", "t", "price", "text"],
            "properties": {
              "symbol": { "type": "string", "enum": hub.names.iter().map(|n| to_slug(n)).collect::<Vec<_>>() },
              "interval": { "type": "string", "enum": Tf::ALL.iter().map(|t| t.label()).collect::<Vec<_>>() },
              "shape": { "type": "string", "enum": ["marker", "level", "zone", "trend", "note"] },
              "t": { "type": "integer", "description": "Unix milliseconds." },
              "price": { "type": "number" },
              "t2": { "type": "integer", "description": "Required for zone and trend." },
              "price2": { "type": "number", "description": "Required for zone and trend." },
              "text": { "type": "string", "maxLength": 280 },
              "author": { "type": "string" },
              "tone": { "type": "string", "enum": ["bull", "bear", "info"] },
              "confidence": { "type": "number", "minimum": 0, "maximum": 1 }
            }
          }}}},
          "responses": { "201": { "description": "Created" }, "400": { "description": "Invalid" } }
        }},
        "/v1/annotations/{symbol}": {
          "get": { "operationId": "listAnnotations", "parameters": [ sym_param ],
                   "responses": { "200": { "description": "OK" } } },
          "delete": { "operationId": "clearAnnotations", "parameters": [ sym_param ],
                      "responses": { "200": { "description": "OK" } } }
        },
        "/health": { "get": { "operationId": "health",
                              "responses": { "200": { "description": "OK" } } } }
      }
    }))
}

pub async fn levels_only(
    State(hub): State<Arc<Hub>>,
    Path(slug): Path<String>,
    Query(q): Query<StateQuery>,
) -> impl IntoResponse {
    let (id, name) = match resolve(&hub, &slug) {
        Ok(v) => v,
        Err(r) => return r,
    };
    let tf = q.interval.as_deref().and_then(Tf::parse).unwrap_or(Tf::M1);
    let lookback = q.lookback.unwrap_or(1000).clamp(30, 5000);
    let bars = hub.tail(id, tf, lookback);
    Json(json!({
        "symbol": name,
        "interval": tf.label(),
        "price": bars.last().map(|b| b.c),
        "levels": crate::engine::levels::levels(&bars, 12),
    }))
    .into_response()
}
