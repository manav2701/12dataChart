//! Server-sent events, for agents.
//!
//! Browsers get the binary protocol over a WebSocket because they need every
//! tick at 60fps. Agents get SSE because it is one GET, works through every
//! proxy, needs no client library, and an LLM runtime can consume it without
//! anyone writing a frame decoder. The two share one broadcast channel, so
//! the cost of an agent subscriber is a filter and a write.

use crate::config::{from_slug, to_slug};
use crate::engine::store::JsonEv;
use crate::engine::Hub;
use crate::model::Tf;
use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::response::sse::{Event, KeepAlive, Sse};
use axum::response::IntoResponse;
use axum::Json;
use futures_util::stream::Stream;
use serde::Deserialize;
use serde_json::json;
use std::convert::Infallible;
use std::sync::Arc;
use std::time::Duration;
use tokio_stream::wrappers::BroadcastStream;
use tokio_stream::StreamExt;

#[derive(Deserialize)]
pub struct StreamQuery {
    #[serde(default)]
    pub interval: Option<String>,
    /// Drop `bar` updates and send only completed bars. An agent reasoning
    /// about closes does not want 12 updates a second.
    #[serde(default)]
    pub closes_only: Option<bool>,
}

fn frame(ev: &JsonEv) -> Event {
    Event::default().event(ev.kind).data(ev.body.as_str())
}

/// One symbol: bar updates, bar closes, and annotations drawn on it.
pub async fn stream_symbol(
    State(hub): State<Arc<Hub>>,
    Path(slug): Path<String>,
    Query(q): Query<StreamQuery>,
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
    let tf = q.interval.as_deref().and_then(Tf::parse).unwrap_or(Tf::M1);
    let want_tf = tf.code();
    let closes_only = q.closes_only.unwrap_or(false);

    // An opening frame with the current state, so a subscriber is useful
    // before the first bar closes rather than after it.
    let hello = {
        let st = hub.state(id, tf, 500);
        let body = serde_json::to_string(&json!({
            "symbol": name,
            "slug": to_slug(&name),
            "interval": tf.label(),
            "price": hub.last_price(id),
            "state": st,
            "annotations": hub.annotations(id),
        }))
        .unwrap_or_else(|_| "{}".into());
        Event::default().event("hello").data(body)
    };

    let rx = BroadcastStream::new(hub.tx_json.subscribe()).filter_map(move |r| {
        let ev = r.ok()?; // a lagged agent subscriber skips, it does not die
        if ev.sym != id {
            return None;
        }
        match ev.tf {
            Some(c) if c != want_tf => return None,
            Some(_) if closes_only && ev.kind != "close" => return None,
            _ => {}
        }
        Some(Ok::<Event, Infallible>(frame(&ev)))
    });

    let stream = futures_util::stream::once(async move { Ok(hello) }).chain(rx);
    sse(stream).into_response()
}

/// Everything, every symbol. Bar closes, annotations and view commands —
/// the tick-rate updates would be a fire hose with nothing on the other end
/// able to use it.
///
/// `view` is here so that a chart open in a browser follows an agent that
/// never touched that browser. Every path that changes the view — the voice
/// session, /v1/chat, the MCP tool, a plain curl — ends at `push_view`, and
/// without this the agent moved the chart for nobody.
pub async fn stream_events(State(hub): State<Arc<Hub>>) -> impl IntoResponse {
    let names = hub.names.clone();
    let hello = Event::default().event("hello").data(
        serde_json::to_string(&json!({
            "service": "horizon",
            "symbols": names.iter().map(|n| to_slug(n)).collect::<Vec<_>>(),
            "events": ["close", "annotation", "view"],
        }))
        .unwrap_or_else(|_| "{}".into()),
    );

    let hub2 = hub.clone();
    let rx = BroadcastStream::new(hub.tx_json.subscribe()).filter_map(move |r| {
        let ev = r.ok()?;
        if !matches!(ev.kind, "close" | "annotation" | "view") {
            return None;
        }
        // The per-symbol stream carries the symbol in its path; this one has
        // to name it in the payload, so wrap rather than pass through.
        let body = format!(
            "{{\"symbol\":\"{}\",\"data\":{}}}",
            to_slug(hub2.name_of(ev.sym)),
            ev.body
        );
        Some(Ok::<Event, Infallible>(Event::default().event(ev.kind).data(body)))
    });

    sse(futures_util::stream::once(async move { Ok(hello) }).chain(rx)).into_response()
}

/// 15 seconds is under every proxy idle timeout worth worrying about, and a
/// comment frame costs nothing.
fn sse<S>(s: S) -> impl IntoResponse
where
    S: Stream<Item = Result<Event, Infallible>> + Send + 'static,
{
    Sse::new(s).keep_alive(
        KeepAlive::new().interval(Duration::from_secs(15)).text("keep-alive"),
    )
}
