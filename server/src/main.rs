mod api;
mod config;
mod engine;
mod feed;
mod model;

use axum::routing::get;
use axum::Router;
use bytes::Bytes;
use config::{Config, FeedKind};
use engine::aggregator::Ev;
use engine::store::JsonEv;
use engine::Hub;
use model::{Tf, Tick};
use std::collections::HashMap;
use std::sync::atomic::Ordering::Relaxed;
use std::sync::Arc;
use tokio::sync::mpsc;
use tower_http::cors::CorsLayer;
use tower_http::services::{ServeDir, ServeFile};

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| "horizon=info,tower_http=warn".into()),
        )
        .init();

    let cfg = Config::from_env();
    let feed_kind = cfg.resolved_feed();
    tracing::info!(?feed_kind, symbols = ?cfg.symbols, port = cfg.port, "booting");

    let hub = Hub::new(&cfg.symbols);

    boot_history(&cfg, &hub).await;

    // ---- ingest ----------------------------------------------------------
    let (tick_tx, tick_rx) = mpsc::channel::<Tick>(8192);

    let source = match feed_kind {
        FeedKind::TwelveData => {
            let key = cfg.api_key.clone().expect("TD_API_KEY required for twelvedata feed");
            let index: HashMap<String, u16> =
                cfg.symbols.iter().enumerate().map(|(i, s)| (s.clone(), i as u16)).collect();
            feed::Source::TwelveData(feed::twelvedata_ws::TwelveData {
                api_key: key,
                symbols: cfg.symbols.clone(),
                index: Arc::new(index),
            })
        }
        _ => feed::Source::Synthetic(feed::synthetic::Synthetic::new(&cfg.symbols)),
    };

    tokio::spawn(async move {
        if let Err(e) = source.run(tick_tx).await {
            tracing::error!(error = %e, "feed terminated");
        }
    });

    tokio::spawn(ingest_loop(hub.clone(), tick_rx));
    tokio::spawn(seed_calibration(hub.clone()));

    // ---- http ------------------------------------------------------------
    let static_dir = cfg.static_dir.clone();
    let index = format!("{static_dir}/index.html");
    let serve = ServeDir::new(&static_dir).fallback(ServeFile::new(index));

    let cfg_arc = Arc::new(cfg.clone());

    // Watch conditions in the background, from boot.
    api::automations::spawn(hub.clone(), cfg_arc.clone());

    let app = Router::new()
        .route("/health", get(api::rest::health))
        .route("/v1/symbols", get(api::rest::symbols))
        .route("/v1/chart/{slug}", get(api::rest::chart))
        .route("/v1/chart/{slug}/state", get(api::rest::chart_state))
        .route("/v1/chart/{slug}/levels", get(api::rest::levels_only))
        .route("/v1/horizon/{slug}", get(api::horizon::horizon))
        .route("/v1/horizon/{slug}/hindcast", get(api::horizon::hindcast))
        .route("/v1/horizon/{slug}/condition", axum::routing::post(api::horizon::condition))
        .route("/v1/horizon/{slug}/calibration", get(api::horizon::calibration))
        .route("/v1/stream/{slug}", get(api::sse::stream_symbol))
        .route("/v1/events", get(api::sse::stream_events))
        .route(
            "/v1/annotations",
            axum::routing::post(api::rest::post_annotation),
        )
        .route(
            "/v1/annotations/{slug}",
            get(api::rest::list_annotations).delete(api::rest::clear_annotations),
        )
        .route(
            "/v1/annotations/{slug}/{id}",
            axum::routing::delete(api::rest::delete_annotation),
        )
        .route("/openapi.json", get(api::rest::openapi))
        .route("/llms.txt", get(api::rest::llms_txt))
        .route("/mcp", axum::routing::post(api::mcp::handler))
        .route(
            "/v1/view/{slug}",
            axum::routing::post(api::chat::post_view),
        )
        .route("/v1/metrics", get(api::rest::metrics))
        .route(
            "/v1/chaos",
            get(api::rest::chaos_get).post(api::rest::chaos_set),
        )
        .route("/v1/metrics/reset", axum::routing::post(api::rest::metrics_reset))
        .route("/ws", get(api::ws_human::handler))
        .layer(axum::middleware::from_fn_with_state(
            hub.clone(),
            time_request,
        ))
        .with_state(hub.clone())
        // The chat agent needs the config too (the API key and which model
        // to call), so it carries its own state and is merged in rather
        // than widening every other handler's extractor.
        .merge(
            Router::new()
                .route("/v1/chat", axum::routing::post(api::chat::chat))
                // Live voice needs the Gemini key, so it rides with chat.
                .route("/v1/voice", get(api::voice::handler))
                // Automations need the config too: outbound email.
                .route("/v1/automations", get(api::automations::list)
                    .post(api::automations::create))
                .route("/v1/automations/templates", get(api::automations::templates))
                .route("/v1/automations/activity", get(api::automations::activity))
                .route("/v1/automations/{id}", axum::routing::patch(api::automations::patch)
                    .delete(api::automations::delete))
                .with_state((hub.clone(), cfg_arc.clone())),
        )
        .fallback_service(serve)
        .layer(CorsLayer::permissive());

    let addr = format!("0.0.0.0:{}", cfg.port);
    let listener = tokio::net::TcpListener::bind(&addr).await?;
    tracing::info!(%addr, static_dir = %cfg.static_dir, "listening");
    axum::serve(listener, app).await?;
    Ok(())
}

/// Load history once at boot: real bars if there is a key, deterministic
/// synthetic bars otherwise, so the renderer always has depth to scroll.
async fn boot_history(cfg: &Config, hub: &Arc<Hub>) {
    let now = feed::synthetic::now_ms();

    if let Some(key) = &cfg.api_key {
        if load_upstream(key, cfg, hub, now).await {
            return;
        }
    }

    for (i, sym) in cfg.symbols.iter().enumerate() {
        let bars = feed::rest::synth_history(sym, Tf::M1, cfg.synth_history_bars, now);
        hub.load_history(i as u16, Tf::M1, &bars);
        rollup(hub, i as u16, &bars);
    }
    tracing::info!(bars = cfg.synth_history_bars, "synthetic history loaded");
}


/// Twelve Data caps one request at 5000 bars. That is three and a half days of
/// minutes -- less depth than the synthetic feed it replaces, and the whole
/// claim of this chart is that it pans a hundred thousand bars without
/// stuttering. So we fetch `M1_PAGES` pages at once rather than one, and pull
/// the hourly and daily series directly instead of rolling them up out of a
/// three-day window. Every symbol we carry trades around the clock, so page N
/// ends exactly N*5000 intervals back and the pages do not have to be walked
/// in order.
const PAGE: usize = 5000;
const M1_PAGES: i64 = 8;

async fn load_upstream(key: &str, cfg: &Config, hub: &Arc<Hub>, now: i64) -> bool {
    let mut jobs = tokio::task::JoinSet::new();
    for page in 0..M1_PAGES {
        let (k, syms) = (key.to_string(), cfg.symbols.clone());
        let end = now - page * PAGE as i64 * Tf::M1.ms();
        jobs.spawn(async move {
            (Tf::M1, feed::rest::backfill_page(&k, &syms, Tf::M1, PAGE, Some(end)).await)
        });
    }
    for tf in [Tf::H1, Tf::D1] {
        let (k, syms) = (key.to_string(), cfg.symbols.clone());
        jobs.spawn(async move {
            (tf, feed::rest::backfill_page(&k, &syms, tf, PAGE, None).await)
        });
    }

    // symbol -> timeframe -> bars, merged across pages.
    let mut got: HashMap<(String, usize), Vec<model::Bar>> = HashMap::new();
    while let Some(done) = jobs.join_next().await {
        let Ok((tf, res)) = done else { continue };
        match res {
            Ok(map) => {
                for (sym, bars) in map {
                    got.entry((sym, tf.idx())).or_default().extend(bars);
                }
            }
            Err(e) => tracing::warn!(error = %e, tf = tf.label(), "backfill page failed"),
        }
    }

    let mut any = false;
    for sym in &cfg.symbols {
        let Some(id) = hub.id_of(sym) else { continue };
        let mut m1 = Vec::new();
        for tf in [Tf::M1, Tf::H1, Tf::D1] {
            let Some(bars) = got.remove(&(sym.clone(), tf.idx())) else { continue };
            let bars = dedupe(bars);
            if bars.is_empty() { continue; }
            tracing::info!(symbol = %sym, tf = tf.label(), bars = bars.len(), "history");
            if tf == Tf::M1 { m1 = bars.clone(); }
            hub.load_history(id, tf, &bars);
            any = true;
        }
        if !m1.is_empty() {
            // M5 and M15 are cheap to derive and nobody scrolls 40,000 bars of
            // them; H1 and D1 came down real, so leave them alone.
            rollup(hub, id, &m1);
            // load_history sets last price from whatever ran last, and D1 is
            // stale by up to a day. The minute series is the live one.
            hub.load_history(id, Tf::M1, &m1);
        }
    }

    if any {
        tracing::info!("history loaded from upstream");
    } else {
        tracing::warn!("upstream returned no usable history; falling back to synthetic");
    }
    any
}

/// Pages overlap at their seams and an upstream can repeat a bar. The ring
/// assumes strictly increasing timestamps, so collapse duplicates here rather
/// than letting the renderer find them.
fn dedupe(mut bars: Vec<model::Bar>) -> Vec<model::Bar> {
    bars.sort_unstable_by_key(|b| b.t);
    bars.dedup_by_key(|b| b.t);
    bars
}

/// Build the higher timeframes from the 1-minute series we just loaded.
fn rollup(hub: &Arc<Hub>, id: u16, m1: &[model::Bar]) {
    for tf in [Tf::M5, Tf::M15] {
        let step = tf.ms();
        let mut out: Vec<model::Bar> = Vec::new();
        for b in m1 {
            let slot = b.t - b.t.rem_euclid(step);
            match out.last_mut() {
                Some(cur) if cur.t == slot => {
                    if b.h > cur.h { cur.h = b.h; }
                    if b.l < cur.l { cur.l = b.l; }
                    cur.c = b.c;
                    cur.v += b.v;
                }
                _ => out.push(model::Bar { t: slot, o: b.o, h: b.h, l: b.l, c: b.c, v: b.v }),
            }
        }
        hub.load_history(id, tf, &out);
    }
}

/// Time every API request.
///
/// Sits above the routes but below the static-file service, so the numbers
/// on the dashboard are the API's own latency and are not diluted by
/// serving JavaScript. Streaming endpoints are excluded for the opposite
/// reason: an SSE connection held open for an hour is not a slow request,
/// and letting one into the histogram would move p99 by four orders of
/// magnitude and make the whole panel meaningless.
async fn time_request(
    axum::extract::State(hub): axum::extract::State<Arc<Hub>>,
    req: axum::extract::Request,
    next: axum::middleware::Next,
) -> axum::response::Response {
    let path = req.uri().path().to_string();
    let long_lived = path.starts_with("/v1/stream")
        || path.starts_with("/v1/events")
        || path.starts_with("/ws");
    let t0 = std::time::Instant::now();
    let res = next.run(req).await;
    if !long_lived {
        hub.metrics.http.record_since(t0);
        hub.metrics.http_requests.fetch_add(1, Relaxed);
    }
    res
}

/// The hot path: tick in, bars updated, frames out. Allocates nothing per tick
/// beyond the frame that actually goes on the wire.
async fn ingest_loop(hub: Arc<Hub>, mut rx: mpsc::Receiver<Tick>) {
    let mut scratch: Vec<Ev> = Vec::with_capacity(32);
    while let Some(tick) = rx.recv().await {
        // One timestamp for the whole tick, read before any work and used
        // for both measurements. Taking it twice would put the cost of
        // reading the clock inside the thing being measured, which at
        // these magnitudes is a material share of it.
        let t0 = std::time::Instant::now();
        hub.ingest(&tick, &mut scratch);
        hub.metrics.aggregate.record_since(t0);
        hub.metrics.ticks.fetch_add(1, Relaxed);

        let bin = hub.tx.receiver_count() > 0;
        let js = hub.tx_json.receiver_count() > 0;
        // Note: we do NOT skip the loop when nobody is listening, because
        // calibration has to settle whether or not anyone is watching.
        // Serialisation is what gets skipped, which is the expensive part.

        for ev in scratch.iter() {
            // A closed bar may make a parked forecast due. Cheap: a lock and
            // a comparison when nothing is due, which is almost always.
            if let Ev::BarClose { sym, tf, bar } = ev {
                hub.settle_horizon(*sym, *tf, bar);
                hub.metrics.bars_closed.fetch_add(1, Relaxed);
            }
            if bin {
                // The number is drawn from the channel the frame is going
                // out on, not from one counter for the whole server, so
                // that consecutive means consecutive to whoever receives it.
                let frame = match ev {
                    Ev::Tick { sym, ts, price } =>
                        api::proto::tick(*sym, hub.next_tick_seq(*sym), *ts, *price),
                    Ev::BarUpd { sym, tf, bar } =>
                        api::proto::bar(api::proto::MSG_BAR_UPD, *sym, tf.code(),
                            hub.next_bar_seq(*sym, *tf), bar),
                    Ev::BarClose { sym, tf, bar } =>
                        api::proto::bar(api::proto::MSG_BAR_CLOSE, *sym, tf.code(),
                            hub.next_bar_seq(*sym, *tf), bar),
                };
                hub.metrics.ws_frames.fetch_add(1, Relaxed);
                hub.metrics.ws_bytes.fetch_add(frame.len() as u64, Relaxed);
                let _ = hub.tx.send(Arc::new(Bytes::from(frame)));
            }
            // Agents get JSON, and only bar-level events: a tick stream is of
            // no use to something that reasons once a bar.
            if js {
                if let Some(e) = json_event(ev) {
                    let _ = hub.tx_json.send(Arc::new(e));
                }
            }
        }
        // Everything this tick will cause has now been handed to the
        // broadcast channel. Past this point the latency belongs to the
        // kernel and the network, not to us, so this is the honest place
        // to stop the clock.
        hub.metrics.tick_to_wire.record_since(t0);
    }
    tracing::error!("ingest loop ended");
}

/// Serialise one aggregator event for the agent channel. Hand-rolled rather
/// than via serde_json::json!: it is six numbers in a fixed shape on a path
/// that runs several times a second, and this avoids building a Value tree
/// only to flatten it again.
fn json_event(ev: &Ev) -> Option<JsonEv> {
    let (sym, tf, bar, kind) = match ev {
        Ev::Tick { .. } => return None,
        Ev::BarUpd { sym, tf, bar } => (*sym, *tf, bar, "bar"),
        Ev::BarClose { sym, tf, bar } => (*sym, *tf, bar, "close"),
    };
    Some(JsonEv {
        sym,
        tf: Some(tf.code()),
        kind,
        body: format!(
            r#"{{"interval":"{}","t":{},"o":{},"h":{},"l":{},"c":{},"v":{}}}"#,
            tf.label(), bar.t, bar.o, bar.h, bar.l, bar.c, bar.v
        ),
    })
}

/// Walk each symbol's history, forecasting from anchors along it and scoring
/// each against a bar it did not see.
///
/// This is why the coverage number is real at the start of a demo instead of
/// zero. It runs on a blocking thread because it is a few hundred
/// milliseconds of pure arithmetic per symbol, and the ingest loop should not
/// feel it.
async fn seed_calibration(hub: Arc<Hub>) {
    use engine::horizon::Params;
    let n = hub.names.len();
    tokio::task::spawn_blocking(move || {
        let t0 = std::time::Instant::now();
        let mut total = 0usize;
        // Two timeframes: enough to make the number meaningful on the ones
        // anyone will look at, without spending a second of boot on the
        // five nobody opens first.
        // All three models, so switching between them in the panel shows a
        // real scored comparison rather than "no data" next to two numbers.
        // The normal-returns model is in there precisely because it is the
        // weakest: a calibration readout that only ever scores the model we
        // like is decoration.
        for tf in [Tf::M1, Tf::M15] {
            for model in engine::horizon::Model::ALL {
                for sym in 0..n as u16 {
                    total += hub.seed_calibration(
                        sym,
                        tf,
                        Params { model, ..Params::default() },
                        120,
                    );
                }
            }
        }
        tracing::info!(
            forecasts = total,
            ms = t0.elapsed().as_millis() as u64,
            "calibration seeded from history"
        );
    })
    .await
    .ok();
}
