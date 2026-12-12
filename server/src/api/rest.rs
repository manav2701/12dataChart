use crate::config::{from_slug, to_slug};
use crate::engine::Hub;
use crate::model::Tf;
use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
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
}

pub async fn health() -> impl IntoResponse {
    Json(json!({ "ok": true, "service": "aether" }))
}

pub async fn symbols(State(hub): State<Arc<Hub>>) -> impl IntoResponse {
    let list: Vec<_> = hub
        .names
        .iter()
        .enumerate()
        .map(|(i, n)| {
            json!({
                "id": i,
                "symbol": n,
                "slug": to_slug(n),
                "price": hub.last_price(i as u16),
            })
        })
        .collect();
    Json(json!({ "symbols": list }))
}

pub async fn chart(
    State(hub): State<Arc<Hub>>,
    Path(slug): Path<String>,
    Query(q): Query<ChartQuery>,
) -> impl IntoResponse {
    let name = from_slug(&slug);
    let Some(id) = hub.id_of(&name) else {
        return (StatusCode::NOT_FOUND, Json(json!({ "error": "unknown symbol", "symbol": name }))).into_response();
    };
    let tf = q
        .interval
        .as_deref()
        .and_then(Tf::parse)
        .unwrap_or(Tf::M1);
    let limit = q.limit.unwrap_or(500).min(5000);
    let bars = hub.tail(id, tf, limit);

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
        },
        "candles": candles,
    }))
    .into_response()
}
