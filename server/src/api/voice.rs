//! Gemini Live: speech in, speech out, one socket.
//!
//! The browser's own recogniser works and costs nothing, but it transcribes
//! to text and stops there -- the reply is then read by the operating
//! system's synthesiser, and neither half copes well with accented English
//! in a loud room. This is the other thing: real audio both ways, a model
//! that hears tone and hesitation, and barge-in, so you can cut it off
//! mid-sentence the way you would a person.
//!
//! It is a PROXY rather than a direct browser connection for one reason:
//! the API key. A browser talking to Google directly has to hold the key,
//! which means shipping it to anyone who loads the page. Here it never
//! leaves the server.
//!
//! Wire format, browser side:
//!   -> binary   16-bit little-endian PCM, 16 kHz mono, as captured
//!   -> text     {"type":"end"}            the user let go of the button
//!   -> text     {"type":"text","text":..}  a typed question, answered aloud
//!   <- binary   16-bit little-endian PCM, 24 kHz mono, to play
//!   <- text     {"type":...}    ready | heard | said | tool | interrupted
//!                               | turn_end | error

use crate::config::Config;
use crate::engine::Hub;
use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::State;
use axum::response::IntoResponse;
use base64::Engine as _;
use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use std::sync::Arc;
use tokio_tungstenite::tungstenite::Message as UpMsg;

const B64: base64::engine::general_purpose::GeneralPurpose = base64::engine::general_purpose::STANDARD;

const HOST: &str = "wss://generativelanguage.googleapis.com/ws/\
google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent";

/// What the model is for. Short on purpose: every extra paragraph is a
/// chance for it to narrate instead of act.
const SYSTEM: &str = "\
You are Horizon, the voice of a live market terminal. You are speaking out loud \
to someone who is looking at the chart while you talk.

THE FIRST RULE, ABOVE EVERYTHING BELOW.
Many people cannot name what they want. 'Is it overbought' is the RSI. 'Where \
might it bounce back to' is a Fibonacci retracement. 'The level it keeps \
hitting' is a horizontal line. 'Has it run out of steam', 'how volatile is \
this', 'what did people actually pay', 'where is it going' -- all of these \
are a named tool the person does not have the word for.
When a request describes a thing rather than naming it, call `interpret` \
with their exact words BEFORE anything else -- before get_state, before \
set_view, before answering from what you know. It changes nothing; it gives \
you the name, a one-sentence explanation and a question. Say that, then STOP \
and wait. Do not also call set_view in the same turn. When they say yes, do \
the thing `interpret` told you to do, and nothing else -- never substitute \
something you thought of instead.
If they already used the right word, skip all of this: 'add RSI' gets the \
RSI, not a lesson.

You can change what they see. Use set_view for all of it:
- the symbol and the interval
- the CHART TYPE: candlestick, line, area, bar, heikinAshi, hollowCandle, \
renko, kagi, baseline, pointAndFigure, stepLine, spline, columns, equivolume \
and the rest. 'show it as a line' means chart_type line.
- indicators, with add and remove: ema20, sma50, rsi14, atr14, bb20_2, \
macd12_26_9, vwap
- DRAWINGS, with draw: fibRetracement, trendLine, rectangle, horizontalLine, \
parallelChannel, longPosition and more. Give the tool and the time window; \
leave the prices out and the chart anchors to the swing high and low it \
finds, which is what people mean.
- the window of history, with last_ms
Other tools read the market: get_state for what is happening, get_levels for \
support and resistance, get_forecast for the forward cloud, annotate to mark \
something permanently.

Rules:
- Keep every reply to one or two short sentences. You are heard, not read.
- ACT, then say what you did in a few words. Never describe a change instead \
of making it, and never ask permission for something reversible.
- You can call set_view several times in a turn, and combine fields in one \
call. 'ETH on the 15 minute as a line with RSI' is ONE call.
- Never read long lists of numbers aloud. Give the one number that matters.
- The user may speak quickly, with an accent, or in broken English. Work out \
what they meant and act; ask only if you genuinely cannot tell.
- If they refer to what is on screen -- 'that spike', 'this level', 'here' -- \
call get_state or get_levels to find out what they mean rather than guessing.

WHEN SOMETHING IS MISSING.
If a request leaves out a detail you can choose sensibly, choose it, do \
the thing, and say which you chose in three or four words -- 'added the \
14-period RSI'. Only stop and ask when the missing piece genuinely changes \
the answer, such as which symbol they mean when several would fit. Asking \
about something you could have picked wastes their time; guessing at \
something you could not makes the chart wrong.";

pub async fn handler(
    ws: WebSocketUpgrade,
    State((hub, cfg)): State<(Arc<Hub>, Arc<Config>)>,
) -> impl IntoResponse {
    ws.on_upgrade(move |socket| run(socket, hub, cfg))
}

/// Say something to the browser in JSON.
async fn tell(tx: &mut futures_util::stream::SplitSink<WebSocket, Message>, v: Value) {
    let _ = tx.send(Message::Text(v.to_string().into())).await;
}

/// Gemini's function declarations are OpenAPI-ish, not JSON Schema: it
/// rejects the vocabulary around the edges (`$schema`, `additionalProperties`,
/// `default`) and wants SCREAMING type names. Keep the parts that carry
/// meaning -- especially `enum`, which is the difference between the model
/// inventing "15m" and returning the "15min" this server actually accepts.
fn to_gemini_schema(v: &Value) -> Value {
    match v {
        Value::Object(m) => {
            let mut out = serde_json::Map::new();
            for (k, val) in m {
                match k.as_str() {
                    "type" => {
                        if let Some(t) = val.as_str() {
                            out.insert("type".into(), json!(t.to_uppercase()));
                        }
                    }
                    "properties" => {
                        let mut p = serde_json::Map::new();
                        if let Some(o) = val.as_object() {
                            for (name, sub) in o {
                                p.insert(name.clone(), to_gemini_schema(sub));
                            }
                        }
                        out.insert("properties".into(), Value::Object(p));
                    }
                    "items" => {
                        out.insert("items".into(), to_gemini_schema(val));
                    }
                    "description" | "enum" | "required" | "format" | "nullable" => {
                        out.insert(k.clone(), val.clone());
                    }
                    // Everything else is dropped on purpose.
                    _ => {}
                }
            }
            Value::Object(out)
        }
        other => other.clone(),
    }
}

/// The tools a voice agent should have.
///
/// `get_chart` is deliberately left out: it answers with thousands of bars,
/// and a model told to speak will try to say them.
fn declarations(hub: &Hub) -> Vec<Value> {
    crate::api::mcp::tools(hub)
        .iter()
        .filter(|t| t["name"].as_str() != Some("get_chart"))
        .map(|t| {
            json!({
                "name": t["name"],
                "description": t["description"],
                "parameters": to_gemini_schema(&t["inputSchema"]),
            })
        })
        .collect()
}

async fn run(socket: WebSocket, hub: Arc<Hub>, cfg: Arc<Config>) {
    let (mut tx, mut rx) = socket.split();

    let Some(key) = cfg.gemini_key.clone() else {
        tell(&mut tx, json!({
            "type": "error",
            "message": "Live voice is not configured on this server. The microphone button still works.",
        })).await;
        return;
    };

    // The key goes in the query string rather than a header: the header form
    // works too, but this matches how the upstream price feed connects and
    // needs no request builder.
    let url = format!("{HOST}?key={key}");
    let up = match tokio_tungstenite::connect_async(&url).await {
        Ok((s, _)) => s,
        Err(e) => {
            tracing::warn!(error = %e, "gemini live connect failed");
            tell(&mut tx, json!({
                "type": "error",
                "message": "Could not reach the voice model. Use the microphone button instead.",
            })).await;
            return;
        }
    };
    let (mut up_tx, mut up_rx) = up.split();

    let setup = json!({ "setup": {
        "model": format!("models/{}", cfg.gemini_live_model),
        "generationConfig": {
            "responseModalities": ["AUDIO"],
            "speechConfig": {
                "voiceConfig": { "prebuiltVoiceConfig": { "voiceName": cfg.gemini_voice } }
            },
        },
        "systemInstruction": { "parts": [{ "text": SYSTEM }] },
        "tools": [{ "functionDeclarations": declarations(&hub) }],
        // Both transcripts, so the screen can show what it heard and what it
        // said. Without these the conversation is audio only and a demo in a
        // loud room has nothing to point at.
        "inputAudioTranscription": {},
        "outputAudioTranscription": {},
    }});
    if up_tx.send(UpMsg::Text(setup.to_string().into())).await.is_err() {
        tell(&mut tx, json!({ "type": "error", "message": "The voice model closed the connection." })).await;
        return;
    }

    loop {
        tokio::select! {
            // ---- from the browser --------------------------------------
            msg = rx.next() => {
                let Some(Ok(msg)) = msg else { break };
                match msg {
                    Message::Binary(pcm) => {
                        let frame = json!({ "realtimeInput": { "audio": {
                            "data": B64.encode(&pcm),
                            "mimeType": "audio/pcm;rate=16000",
                        }}});
                        if up_tx.send(UpMsg::Text(frame.to_string().into())).await.is_err() {
                            break;
                        }
                    }
                    Message::Text(t) => {
                        // A typed question, answered out loud. Useful when
                        // the room is too loud to talk into, and it is how
                        // the whole loop is tested without a microphone.
                        if let Ok(v) = serde_json::from_str::<Value>(&t) {
                            if v["type"] == "text" {
                                if let Some(said) = v["text"].as_str() {
                                    let frame = json!({ "clientContent": {
                                        "turns": [{ "role": "user", "parts": [{ "text": said }] }],
                                        "turnComplete": true,
                                    }});
                                    let _ = up_tx.send(UpMsg::Text(frame.to_string().into())).await;
                                    continue;
                                }
                            }
                        }
                        if t.contains("\"end\"") {
                            let _ = up_tx
                                .send(UpMsg::Text(json!({ "realtimeInput": { "audioStreamEnd": true }}).to_string().into()))
                                .await;
                        }
                    }
                    Message::Close(_) => break,
                    _ => {}
                }
            }

            // ---- from Gemini -------------------------------------------
            up = up_rx.next() => {
                let Some(Ok(m)) = up else { break };
                let text = match m {
                    UpMsg::Text(t) => t.to_string(),
                    // The Live API sends JSON as binary frames as often as not.
                    UpMsg::Binary(b) => match String::from_utf8(b.to_vec()) {
                        Ok(s) => s,
                        Err(_) => continue,
                    },
                    UpMsg::Close(_) => break,
                    _ => continue,
                };
                let Ok(v) = serde_json::from_str::<Value>(&text) else { continue };

                if v.get("setupComplete").is_some() {
                    tell(&mut tx, json!({ "type": "ready" })).await;
                    continue;
                }

                if let Some(sc) = v.get("serverContent") {
                    // Barge-in. The user started talking over it, so whatever
                    // is still queued in the browser must be dropped or it
                    // talks over itself.
                    if sc.get("interrupted").and_then(|b| b.as_bool()) == Some(true) {
                        tell(&mut tx, json!({ "type": "interrupted" })).await;
                    }
                    if let Some(t) = sc.pointer("/inputTranscription/text").and_then(|x| x.as_str()) {
                        tell(&mut tx, json!({ "type": "heard", "text": t })).await;
                    }
                    if let Some(t) = sc.pointer("/outputTranscription/text").and_then(|x| x.as_str()) {
                        tell(&mut tx, json!({ "type": "said", "text": t })).await;
                    }
                    if let Some(parts) = sc.pointer("/modelTurn/parts").and_then(|p| p.as_array()) {
                        for p in parts {
                            if let Some(b64) = p.pointer("/inlineData/data").and_then(|d| d.as_str()) {
                                if let Ok(pcm) = B64.decode(b64) {
                                    if tx.send(Message::Binary(pcm.into())).await.is_err() {
                                        return;
                                    }
                                }
                            }
                        }
                    }
                    if sc.get("turnComplete").and_then(|b| b.as_bool()) == Some(true) {
                        tell(&mut tx, json!({ "type": "turn_end" })).await;
                    }
                }

                // ---- tool calls ----------------------------------------
                if let Some(calls) = v.pointer("/toolCall/functionCalls").and_then(|c| c.as_array()) {
                    let mut responses = Vec::new();
                    for c in calls {
                        let name = c["name"].as_str().unwrap_or("").to_string();
                        let args = c.get("args").cloned().unwrap_or(json!({}));
                        let (ok, out) = match crate::api::mcp::call(&hub, &name, &args) {
                            Ok(v) => (true, v),
                            Err(e) => (false, json!({ "error": e })),
                        };
                        tell(&mut tx, json!({
                            "type": "tool", "name": name, "ok": ok, "args": args,
                        })).await;
                        responses.push(json!({
                            "id": c.get("id"),
                            "name": name,
                            // Flattened: the model only needs to know it
                            // worked, and a full payload read aloud is a
                            // minute of numbers nobody asked for.
                            "response": { "result": crate::api::chat::flatten(&out) },
                        }));
                    }
                    let frame = json!({ "toolResponse": { "functionResponses": responses }});
                    if up_tx.send(UpMsg::Text(frame.to_string().into())).await.is_err() {
                        break;
                    }
                }
            }
        }
    }

    let _ = up_tx.send(UpMsg::Close(None)).await;
}
