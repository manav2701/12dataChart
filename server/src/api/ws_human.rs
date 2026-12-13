use crate::api::proto;
use crate::config::from_slug;
use crate::engine::Hub;
use crate::model::Tf;
use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::State;
use axum::response::IntoResponse;
use crate::engine::chaos::Dice;
use crate::engine::store::now_ms;
use futures_util::{SinkExt, StreamExt};
use serde::Deserialize;
use std::sync::atomic::Ordering::Relaxed;
use std::sync::Arc;

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "lowercase")]
enum ClientMsg {
    Subscribe {
        symbol: String,
        #[serde(default)]
        tf: Option<String>,
        #[serde(default)]
        limit: Option<usize>,
    },
}

pub async fn handler(ws: WebSocketUpgrade, State(hub): State<Arc<Hub>>) -> impl IntoResponse {
    ws.on_upgrade(move |socket| run(socket, hub))
}

async fn run(socket: WebSocket, hub: Arc<Hub>) {
    let (mut tx, mut rx) = socket.split();
    let mut bus = hub.tx.subscribe();

    // Filter state: a browser watches exactly one symbol+timeframe at a time.
    let mut want_sym: Option<u16> = None;
    let mut want_tf: u8 = Tf::M1.code();
    let mut want_tfv: Tf = Tf::M1;
    let mut want_limit: usize = 3000;

    // Chaos is per connection: its own dice, its own held frame, its own
    // view of the disconnect epoch. Two browsers side by side therefore
    // get different damage from one setting, which is what a real outage
    // looks like and which makes a side-by-side demo worth doing.
    let mut dice = Dice::seeded(now_ms() as u64 ^ (&hub as *const _ as u64));
    // A held frame waits behind this many others before it is let go.
    // One was not enough to be interesting: at a given timeframe the
    // frame immediately behind is usually another update to the SAME
    // bar, so releasing after one slot is a same-timestamp replace, not
    // a late bar. Three slots reliably crosses a bar boundary, which is
    // the case worth proving -- the browser receives a bar older than
    // one it has already drawn.
    const HOLD_SLOTS: u8 = 3;
    let mut held: Option<(bytes::Bytes, u8)> = None;
    let mut my_epoch = hub.chaos.disconnect_epoch.load(Relaxed);

    /// Read the sequence BEFORE the bars, never after. An update landing
    /// between the two then appears in the snapshot and is sent again, and
    /// a bar update is an upsert keyed on its timestamp, so applying it
    /// twice changes nothing. The other order would let that same update
    /// fall into neither the snapshot nor the client's expected range --
    /// a hole, silently, which is the whole failure this is here to stop.
    fn snap(hub: &Arc<Hub>, id: u16, tfv: Tf, n: usize) -> bytes::BytesMut {
        let seq = hub.bar_seq_now(id, tfv);
        let bars = hub.tail(id, tfv, n);
        proto::snapshot(id, tfv.code(), seq, &bars)
    }

    loop {
        tokio::select! {
            incoming = rx.next() => {
                let Some(Ok(msg)) = incoming else { break };
                let Message::Text(text) = msg else { continue };
                let Ok(ClientMsg::Subscribe { symbol, tf, limit }) = serde_json::from_str(&text) else {
                    tracing::debug!(%text, "bad client message");
                    continue;
                };
                let name = from_slug(&symbol);
                let Some(id) = hub.id_of(&name) else {
                    tracing::debug!(%name, "subscribe to unknown symbol");
                    continue;
                };
                let tfv = tf.as_deref().and_then(Tf::parse).unwrap_or(Tf::M1);
                want_sym = Some(id);
                want_tf = tfv.code();

                want_tfv = tfv;
                want_limit = limit.unwrap_or(3000).min(150_000);
                let frame = snap(&hub, id, tfv, want_limit);
                if tx.send(Message::Binary(frame.freeze())).await.is_err() {
                    break;
                }
            }
            frame = bus.recv() => {
                match frame {
                    Ok(bytes) => {
                        // Header is [type][tf][sym_lo][sym_hi]...
                        if bytes.len() < 8 { continue; }
                        let kind = bytes[0];
                        let tf = bytes[1];
                        let sym = u16::from_le_bytes([bytes[2], bytes[3]]);
                        if want_sym != Some(sym) { continue; }
                        if kind != proto::MSG_TICK && tf != want_tf { continue; }

                        // ---- deliberate damage, if a window is open ----
                        //
                        // Everything below touches this socket only. The
                        // rings behind `hub` are untouched and stay
                        // correct, which is the whole point: when the
                        // browser notices the hole and asks again, there
                        // is a right answer waiting for it.
                        let now = now_ms();
                        if hub.chaos.active(now) {
                            let epoch = hub.chaos.disconnect_epoch.load(Relaxed);
                            if epoch != my_epoch {
                                my_epoch = epoch;
                                hub.chaos.disconnected.fetch_add(1, Relaxed);
                                tracing::info!("chaos: cutting this socket");
                                break;
                            }

                            let stall = hub.chaos.stall_ms.load(Relaxed);
                            if stall > 0 {
                                // Really sleep. While we are here the
                                // broadcast channel laps us and the lag
                                // arm below resyncs this client -- which
                                // is the recovery worth demonstrating,
                                // not one we fake by sending a snapshot.
                                hub.chaos.stalled.fetch_add(1, Relaxed);
                                hub.chaos.stall_ms.store(0, Relaxed);
                                tokio::time::sleep(
                                    std::time::Duration::from_millis(stall as u64),
                                ).await;
                                continue;
                            }

                            if dice.hits(hub.chaos.drop_pct.load(Relaxed)) {
                                hub.chaos.dropped.fetch_add(1, Relaxed);
                                continue;
                            }

                            if dice.hits(hub.chaos.reorder_pct.load(Relaxed)) && held.is_none() {
                                // Keep it back and let the next one
                                // overtake. The browser then receives a
                                // bar older than one it has already
                                // drawn, which until this morning it
                                // threw away.
                                held = Some((bytes.as_ref().clone(), HOLD_SLOTS));
                                hub.chaos.reordered.fetch_add(1, Relaxed);
                                continue;
                            }

                            let dup = dice.hits(hub.chaos.dup_pct.load(Relaxed));
                            if tx.send(Message::Binary(bytes.as_ref().clone())).await.is_err() {
                                break;
                            }
                            if dup {
                                hub.chaos.duplicated.fetch_add(1, Relaxed);
                                if tx.send(Message::Binary(bytes.as_ref().clone())).await.is_err() {
                                    break;
                                }
                            }
                            if let Some((late, left)) = held.take() {
                                if left > 1 {
                                    held = Some((late, left - 1));
                                } else if tx.send(Message::Binary(late)).await.is_err() {
                                    break;
                                }
                            }
                            continue;
                        }

                        // A held frame outliving the window still goes
                        // out: chaos ending must not itself lose a bar.
                        if let Some((late, _)) = held.take() {
                            let _ = tx.send(Message::Binary(late)).await;
                        }
                        if tx.send(Message::Binary(bytes.as_ref().clone())).await.is_err() {
                            break;
                        }
                    }
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(n)) => {
                        // This client fell behind and the broadcast channel
                        // dropped frames to keep going. Logging it tells us;
                        // it does not tell the browser, which until now kept
                        // drawing a chart that was quietly missing bars.
                        //
                        // Say so on the wire, then re-send the truth. The
                        // snapshot is authoritative, so one overrun costs a
                        // redraw instead of a wrong chart.
                        tracing::warn!(skipped = n, "client lagged; resyncing");
                        hub.metrics.resyncs.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                        let Some(id) = want_sym else { continue };
                        let frame = snap(&hub, id, want_tfv, want_limit);
                        let notice = proto::resync(id, want_tf, hub.bar_seq_now(id, want_tfv), n);
                        if tx.send(Message::Binary(notice.freeze())).await.is_err() {
                            break;
                        }
                        if tx.send(Message::Binary(frame.freeze())).await.is_err() {
                            break;
                        }
                    }
                    Err(_) => break,
                }
            }
        }
    }
}
