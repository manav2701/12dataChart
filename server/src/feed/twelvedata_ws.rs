use crate::model::Tick;
use futures_util::{SinkExt, StreamExt};
use serde::Deserialize;
use std::collections::HashMap;
use std::sync::Arc;
use tokio::sync::mpsc;
use tokio::time::{timeout, Duration, Instant};
use tokio_tungstenite::tungstenite::Message;

const WS_URL: &str = "wss://ws.twelvedata.com/v1/quotes/price";
/// Docs say "every 10 seconds or so".
const HEARTBEAT: Duration = Duration::from_secs(10);
/// No price event for this long means the socket is dead even though TCP is up.
const STALE_AFTER: Duration = Duration::from_secs(30);

pub struct TwelveData {
    pub api_key: String,
    pub symbols: Vec<String>,
    pub index: Arc<HashMap<String, u16>>,
}

#[derive(Deserialize, Debug)]
struct Event {
    event: String,
    #[serde(default)]
    symbol: Option<String>,
    #[serde(default)]
    timestamp: Option<i64>,
    #[serde(default)]
    price: Option<f64>,
    #[serde(default)]
    day_volume: Option<f64>,
    #[serde(default)]
    status: Option<String>,
    #[serde(default)]
    success: Option<serde_json::Value>,
    #[serde(default)]
    fails: Option<serde_json::Value>,
}

impl TwelveData {
    /// Reconnects forever with jittered backoff. Never returns while `out` lives.
    pub async fn run(self, out: mpsc::Sender<Tick>) -> anyhow::Result<()> {
        let mut backoff = 1u64;
        loop {
            match self.session(&out).await {
                Ok(()) => {
                    tracing::warn!("upstream closed cleanly; reconnecting");
                    backoff = 1;
                }
                Err(e) => {
                    tracing::error!(error = %e, backoff_s = backoff, "upstream session failed");
                }
            }
            if out.is_closed() {
                return Ok(());
            }
            let jitter = fastrand_ms();
            tokio::time::sleep(Duration::from_millis(backoff * 1000 + jitter)).await;
            backoff = (backoff * 2).min(30);
        }
    }

    async fn session(&self, out: &mpsc::Sender<Tick>) -> anyhow::Result<()> {
        let url = format!("{WS_URL}?apikey={}", self.api_key);
        let (ws, _) = tokio_tungstenite::connect_async(&url).await?;
        let (mut tx, mut rx) = ws.split();

        let sub = serde_json::json!({
            "action": "subscribe",
            "params": { "symbols": self.symbols.join(",") }
        });
        tx.send(Message::Text(sub.to_string().into())).await?;
        tracing::info!(symbols = %self.symbols.join(","), "subscribed upstream");

        let mut hb = tokio::time::interval(HEARTBEAT);
        hb.tick().await; // fire immediately, then every 10s
        let mut last_price_at = Instant::now();

        loop {
            tokio::select! {
                _ = hb.tick() => {
                    tx.send(Message::Text("{\"action\":\"heartbeat\"}".to_string().into())).await?;
                    if last_price_at.elapsed() > STALE_AFTER {
                        anyhow::bail!("no price event for {}s", STALE_AFTER.as_secs());
                    }
                }
                msg = timeout(STALE_AFTER, rx.next()) => {
                    let msg = match msg {
                        Err(_) => anyhow::bail!("read timed out"),
                        Ok(None) => return Ok(()),
                        Ok(Some(m)) => m?,
                    };
                    let text = match msg {
                        Message::Text(t) => t.to_string(),
                        Message::Binary(b) => String::from_utf8_lossy(&b).into_owned(),
                        Message::Ping(p) => { tx.send(Message::Pong(p)).await?; continue; }
                        Message::Close(_) => return Ok(()),
                        _ => continue,
                    };
                    let Ok(ev) = serde_json::from_str::<Event>(&text) else {
                        tracing::debug!(raw = %text, "unparsed upstream frame");
                        continue;
                    };
                    match ev.event.as_str() {
                        "price" => {
                            let (Some(sym), Some(price)) = (ev.symbol.as_deref(), ev.price) else { continue };
                            let Some(&id) = self.index.get(sym) else {
                                tracing::debug!(%sym, "price for unsubscribed symbol");
                                continue;
                            };
                            last_price_at = Instant::now();
                            let ts = ev.timestamp.map(|s| s * 1000).unwrap_or_else(super::synthetic::now_ms);
                            if out.send(Tick { sym: id, ts, price, day_volume: ev.day_volume }).await.is_err() {
                                return Ok(());
                            }
                        }
                        "subscribe-status" => {
                            // Logging `fails` is how you find out a symbol string is
                            // wrong, instead of staring at an empty chart.
                            tracing::info!(
                                status = ?ev.status,
                                success = %ev.success.unwrap_or(serde_json::Value::Null),
                                fails = %ev.fails.unwrap_or(serde_json::Value::Null),
                                "subscribe-status"
                            );
                        }
                        "heartbeat" => {}
                        other => tracing::debug!(event = other, raw = %text, "upstream event"),
                    }
                }
            }
        }
    }
}

fn fastrand_ms() -> u64 {
    use std::time::{SystemTime, UNIX_EPOCH};
    (SystemTime::now().duration_since(UNIX_EPOCH).unwrap().subsec_nanos() % 800) as u64
}
