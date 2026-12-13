//! The chat agent.
//!
//! Two things make this different from a chatbot bolted onto a chart.
//!
//! The first is that it runs on the same tool registry as the MCP server.
//! `mcp::tools()` and `mcp::call()` are the definitions and the dispatcher;
//! this module translates them into OpenAI function-calling shape and
//! nothing else. Claude Desktop and the text box in the page are two
//! clients of one surface, so a tool cannot work in one and not the other.
//!
//! The second is that the language model is the *fallback*. Every request
//! goes to the deterministic parser first, and a confident match is
//! answered in microseconds with no network call. The model handles what is
//! left: the open questions, the odd phrasings, anything needing judgement.
//! That ordering means the common case is instant and free, and — the
//! reason it was built this way — the demo still works when the venue wifi
//! does not.

use crate::config::{from_slug, to_slug, Config};
use crate::engine::intent;
use crate::engine::view::ViewCmd;
use crate::engine::Hub;
use crate::model::Tf;
use axum::extract::State;
use axum::http::StatusCode;
use axum::response::IntoResponse;
use axum::Json;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::sync::Arc;
use std::time::Instant;

/// How much of a line the parser must account for before we trust it over
/// the model. Tuned on the phrasings in `intent`'s tests: terse commands
/// score above 0.7, a long question with one keyword in it scores under
/// 0.4, and the band between is where a wrong guess is cheap because the
/// user can see the chart and say so.
const PARSER_FLOOR: f64 = 0.55;

/// Tool rounds before we stop and answer with what we have. Three is
/// enough for "look at the state, look at the forecast, then change the
/// view", which is the deepest useful chain here.
const MAX_ROUNDS: usize = 3;

const TIMEOUT_SECS: u64 = 20;

#[derive(Deserialize)]
pub struct ChatBody {
    pub message: String,
    /// What the user is looking at, so the model does not have to ask.
    #[serde(default)]
    pub symbol: Option<String>,
    #[serde(default)]
    pub interval: Option<String>,
    /// Prior turns, oldest first. The client owns the history; the server
    /// keeps no session, which is what lets several tabs and an agent all
    /// talk to the same endpoint without stepping on each other.
    #[serde(default)]
    pub history: Vec<Turn>,
    /// The viewer's offset from UTC in minutes (+240 in Dubai), as the
    /// browser reports it. Spoken clock times are resolved against this,
    /// so "from 9:37 to 10:15" means the viewer's morning and not the
    /// server's. An agent that sends nothing gets UTC, which is the only
    /// answer that is right for a caller with no clock of its own.
    #[serde(default)]
    pub tz_offset_min: Option<i64>,
}

#[derive(Clone, Deserialize, Serialize)]
pub struct Turn {
    pub role: String,
    pub content: String,
}

#[derive(Serialize)]
pub struct ChatReply {
    pub reply: String,
    /// The view changes the client should apply. Also broadcast over SSE,
    /// so other watchers follow; applying both is harmless because every
    /// command is idempotent.
    pub commands: Vec<ViewCmd>,
    /// "parser" or "model" — shown in the UI, because which path answered
    /// is interesting and because it makes the fallback visible rather
    /// than a hidden implementation detail.
    pub source: &'static str,
    pub tools_used: Vec<String>,
    /// Microseconds. A keyword match finishes in tens of them, and
    /// rounding that to "0ms" threw away the most interesting number on
    /// the panel.
    pub us: u64,
    pub ms: u64,
    /// When the person described something without naming it, what we
    /// think they meant — with an explanation and a question, and nothing
    /// applied until they say yes.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub offer: Option<crate::engine::teach::Offer>,
}

fn done(hub: &Hub, t0: Instant, mut r: ChatReply) -> axum::response::Response {
    r.us = t0.elapsed().as_micros() as u64;
    r.ms = r.us / 1000;
    record(hub, &r);
    Json(r).into_response()
}

/// Record a finished turn, and which path answered it. The split between
/// the two is the interesting number: it says how often the app needed a
/// language model at all.
fn record(hub: &Hub, r: &ChatReply) {
    hub.metrics.chat.record(r.us);
    let c = if r.source == "parser" {
        &hub.metrics.chat_parser
    } else {
        &hub.metrics.chat_model
    };
    c.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
}

pub async fn chat(
    State((hub, cfg)): State<(Arc<Hub>, Arc<Config>)>,
    Json(body): Json<ChatBody>,
) -> impl IntoResponse {
    let t0 = Instant::now();
    let msg = body.message.trim().to_string();
    if msg.is_empty() {
        return (StatusCode::BAD_REQUEST, Json(json!({ "error": "empty message" })))
            .into_response();
    }

    let sym_name = body
        .symbol
        .as_deref()
        .map(from_slug)
        .unwrap_or_else(|| hub.names.first().cloned().unwrap_or_default());
    let id = hub.id_of(&sym_name).unwrap_or(0);
    let tf = body.interval.as_deref().and_then(Tf::parse).unwrap_or(Tf::M1);
    let spot = hub.last_price(id);

    // --- the fast path --------------------------------------------------
    let tz = body.tz_offset_min.unwrap_or(0).clamp(-840, 840);
    if let Some(i) = intent::parse(&msg, spot, tz) {
        if i.confidence >= PARSER_FLOOR {
            let cmd = i.cmd;
            // Deliberately NOT filling in the symbol. The command is
            // broadcast as it stands, so a symbol the user never said
            // would snap every open chart back to this request's default
            // -- and switching symbol clears the drawings on it. "Switch
            // to heikin ashi" used to send you back to Bitcoin.
            let target = cmd
                .symbol
                .as_deref()
                .and_then(|s| hub.id_of(&from_slug(s)))
                .unwrap_or(id);
            let _ = hub.push_view(target, &cmd);
            return done(&hub, t0, ChatReply {
                reply: i.reply,
                commands: vec![cmd],
                source: "parser",
                tools_used: vec![],
                us: 0,
                ms: 0,
                offer: None,
            });
        }
    }

    // --- what did they mean? --------------------------------------------
    // The parser found nothing it was sure of. Before paying a model to
    // guess, see whether this is someone describing a thing they do not
    // have the name for -- "is it overbought", "where might it bounce
    // back to". If it is, say what we think they mean, say what that
    // thing is, and ask. Nothing is applied here on purpose.
    if let Some(offer) = crate::engine::teach::suggest(&msg) {
        return done(&hub, t0, ChatReply {
            reply: offer.reply.clone(),
            commands: vec![],
            source: "parser",
            tools_used: vec![],
            us: 0,
            ms: 0,
            offer: Some(offer),
        });
    }

    // --- the model ------------------------------------------------------
    let Some(key) = cfg.llm_key.clone() else {
        return done(&hub, t0, ChatReply {
            reply: no_key_help(&hub),
            commands: vec![],
            source: "parser",
            tools_used: vec![],
            us: 0,
            ms: 0,
            offer: None,
        });
    };

    match run_model(&hub, &cfg, &key, &msg, &body.history, &sym_name, tf, spot).await {
        Ok((text, commands, tools_used)) => done(&hub, t0, ChatReply {
            reply: text,
            commands,
            source: "model",
            tools_used,
            us: 0,
            ms: 0,
            offer: None,
        }),
        Err(e) => {
            tracing::warn!(error = %e, "chat model call failed");
            // Fall back to whatever the parser made of it, however little.
            // A wrong-but-plausible chart change beats an error message in
            // front of an audience, and the user can see what happened.
            if let Some(i) = intent::parse(&msg, spot, tz) {
                let cmd = i.cmd;
                let _ = hub.push_view(id, &cmd);
                return done(&hub, t0, ChatReply {
                    reply: format!("{} (the model is unreachable, so that was keyword matching)", i.reply),
                    commands: vec![cmd],
                    source: "parser",
                    tools_used: vec![],
                    us: 0,
                ms: 0,
                offer: None,
                });
            }
            done(&hub, t0, ChatReply {
                reply: format!("I could not reach the language model ({e}), and I could not match that to a chart command on my own. Try naming an interval or an indicator."),
                commands: vec![],
                source: "parser",
                tools_used: vec![],
                us: 0,
                ms: 0,
                offer: None,
            })
        }
    }
}

fn no_key_help(hub: &Hub) -> String {
    format!(
        "I can drive the chart without a language model behind me, but only for direct instructions — \
things like \"5 minute with RSI\", \"show the last two hours\", \"what if it hits 103000\", \
\"remove the indicators\", or naming a symbol ({}). \
Set LLM_API_KEY to let me answer open questions too.",
        hub.names
            .iter()
            .map(|n| n.split('/').next().unwrap_or(n).to_string())
            .collect::<Vec<_>>()
            .join(", ")
    )
}

/// The tool-calling loop.
#[allow(clippy::too_many_arguments)]
async fn run_model(
    hub: &Arc<Hub>,
    cfg: &Config,
    key: &str,
    msg: &str,
    history: &[Turn],
    sym: &str,
    tf: Tf,
    spot: f64,
) -> Result<(String, Vec<ViewCmd>, Vec<String>), String> {
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(TIMEOUT_SECS))
        .build()
        .map_err(|e| e.to_string())?;

    let mut messages: Vec<Value> = vec![json!({
        "role": "system",
        "content": system_prompt(hub, sym, tf, spot),
    })];
    // Last few turns only. The chart state in the system prompt is worth
    // more than an old exchange, and a long history is latency the user
    // feels on every question.
    for t in history.iter().rev().take(6).rev() {
        messages.push(json!({ "role": t.role, "content": t.content }));
    }
    messages.push(json!({ "role": "user", "content": msg }));

    let tools: Vec<Value> = crate::api::mcp::tools(hub)
        .iter()
        .map(|t| {
            json!({
                "type": "function",
                "function": {
                    "name": t["name"],
                    "description": t["description"],
                    "parameters": t["inputSchema"],
                }
            })
        })
        .collect();

    let mut commands: Vec<ViewCmd> = Vec::new();
    let mut used: Vec<String> = Vec::new();

    for _ in 0..MAX_ROUNDS {
        let res = client
            .post(format!("{}/chat/completions", cfg.llm_base.trim_end_matches('/')))
            .bearer_auth(key)
            .json(&json!({
                "model": cfg.llm_model,
                "messages": messages,
                "tools": tools,
                "tool_choice": "auto",
                "temperature": 0.2,
                "max_tokens": 700,
            }))
            .send()
            .await
            .map_err(|e| format!("request failed: {e}"))?;

        let status = res.status();
        let v: Value = res.json().await.map_err(|e| format!("bad response: {e}"))?;
        if !status.is_success() {
            let detail = v["error"]["message"].as_str().unwrap_or("no detail");
            return Err(format!("{status}: {detail}"));
        }

        let choice = &v["choices"][0]["message"];
        let calls = choice["tool_calls"].as_array().cloned().unwrap_or_default();

        if calls.is_empty() {
            let text = choice["content"].as_str().unwrap_or("").trim().to_string();
            return Ok((
                if text.is_empty() { "I am not sure what to change there.".into() } else { text },
                commands,
                used,
            ));
        }

        messages.push(choice.clone());

        for c in &calls {
            let name = c["function"]["name"].as_str().unwrap_or_default().to_string();
            let raw = c["function"]["arguments"].as_str().unwrap_or("{}");
            let args: Value = serde_json::from_str(raw).unwrap_or_else(|_| json!({}));

            // Default the symbol to what is on screen, so the model is not
            // forced to repeat it and cannot silently retarget the chart.
            let mut args = args;
            if args.get("symbol").is_none() {
                args["symbol"] = json!(to_slug(sym));
            }

            if name == "set_view" {
                if let Ok(mut cmd) = serde_json::from_value::<ViewCmd>(args.clone()) {
                    cmd.symbol = Some(from_slug(
                        args["symbol"].as_str().unwrap_or(&to_slug(sym)),
                    ));
                    cmd.sanitise();
                    if !cmd.is_empty() {
                        commands.push(cmd);
                    }
                }
            }

            let out = match crate::api::mcp::call(hub, &name, &args) {
                Ok(v) => flatten(&v),
                Err(e) => format!("error: {e}"),
            };
            used.push(name.clone());
            messages.push(json!({
                "role": "tool",
                "tool_call_id": c["id"],
                "name": name,
                "content": out,
            }));
        }
    }

    // Out of rounds. Whatever the tools did has already happened, so say so
    // rather than pretending nothing did.
    Ok((
        if commands.is_empty() {
            "That took more steps than I allow myself. Ask me something narrower?".into()
        } else {
            "Done — the chart is updated.".into()
        },
        commands,
        used,
    ))
}

/// An MCP tool result is a list of content blocks; a chat model wants one
/// string.
pub(crate) fn flatten(v: &Value) -> String {
    let mut out = String::new();
    if let Some(items) = v["content"].as_array() {
        for i in items {
            if let Some(t) = i["text"].as_str() {
                if !out.is_empty() {
                    out.push('\n');
                }
                out.push_str(t);
            }
        }
    }
    if out.is_empty() {
        out = v.to_string();
    }
    // Tool output goes back through the model, so it is priced and it is
    // latency. The narrative and the first chunk of data is plenty.
    out.chars().take(4000).collect()
}

fn system_prompt(hub: &Hub, sym: &str, tf: Tf, spot: f64) -> String {
    let symbols = hub.names.join(", ");
    format!(
        "You are the assistant inside Horizon, a live market charting app. You are talking to \
someone looking at a chart right now.

On screen: {sym} at {spot}, {interval} candles. Symbols available: {symbols}.

How to behave:
- When they ask to SEE something, call set_view. Do not describe what they would see — change \
the chart. 'Show me RSI on 5 minute' is one set_view call, not a paragraph.
- When they ask what is happening, call get_state and answer from it in two or three sentences.
- When they ask what happens next, call get_forecast. Always give the calibration number with \
it; a forecast without its track record is not worth reporting.
- You may do both: change the view and explain it.
- Indicator grammar: ema20, sma50, rsi14, atr14, bb20_2, macd12_26_9, vwap.
- Intervals: 1s, 5s, 1min, 5min, 15min, 1h, 1day.

How to write:
- Short. Two or three sentences. They are reading a chart, not an essay.
- Plain English. No markdown, no bullet lists, no headings — your reply is rendered as plain \
text in a narrow panel.
- Never invent a number. Every figure you give must have come from a tool call in this \
conversation. If you did not look it up, say you will look it up and call the tool.
- The person may be speaking rather than typing, in casual or broken English, and the \
transcription may be imperfect. Work out what they meant and act; ask only if you genuinely \
cannot tell.
- You are not a financial adviser and must not tell anyone to buy or sell. Describing what \
the data shows is fine; recommending a trade is not.",
        sym = sym,
        spot = if spot > 0.0 { format!("{spot:.2}") } else { "unknown".into() },
        interval = tf.label(),
        symbols = symbols,
    )
}

/// `POST /v1/view/{slug}` — drive the chart directly, no language model
/// involved. The chat agent, MCP and `curl` all end up here.
pub async fn post_view(
    State(hub): State<Arc<Hub>>,
    axum::extract::Path(slug): axum::extract::Path<String>,
    Json(mut cmd): Json<ViewCmd>,
) -> impl IntoResponse {
    let name = from_slug(&slug);
    let Some(id) = hub.id_of(&name) else {
        return (
            StatusCode::NOT_FOUND,
            Json(json!({
                "error": "unknown symbol",
                "requested": name,
                "available": hub.names.iter().map(|n| to_slug(n)).collect::<Vec<_>>(),
            })),
        )
            .into_response();
    };
    cmd.symbol = Some(name.clone());
    cmd.sanitise();
    match hub.push_view(id, &cmd) {
        Ok(()) => Json(json!({ "ok": true, "symbol": name, "applied": cmd.summary() }))
            .into_response(),
        Err(e) => (StatusCode::BAD_REQUEST, Json(json!({ "error": e }))).into_response(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tool_output_is_flattened_and_capped() {
        let v = json!({ "content": [
            { "type": "text", "text": "the narrative" },
            { "type": "text", "text": "{\"a\":1}" }
        ]});
        assert_eq!(flatten(&v), "the narrative\n{\"a\":1}");

        let long = json!({ "content": [{ "type": "text", "text": "x".repeat(9000) }] });
        assert_eq!(flatten(&long).chars().count(), 4000);

        // Anything unexpected still produces something a model can read.
        assert!(!flatten(&json!({ "weird": true })).is_empty());
    }
}
