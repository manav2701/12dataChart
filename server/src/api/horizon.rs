//! `/v1/horizon` — the forward half of the chart, for both surfaces.
//!
//! The browser asks for the density grid and draws a cloud. An agent asks
//! for the quantiles and the terminal distribution and reasons about them.
//! The conditioning endpoint is the same thing from two sides: on the chart
//! it is "drag a line and watch the cloud recompute", to an agent it is
//! "what is the probability of X, and what does the world look like if it
//! happens". One operation, two surfaces.

use crate::config::{from_slug, to_slug};
use crate::engine::horizon::{terminal_stats, Condition, Ensemble, Model, Params};
use crate::engine::horizon_store::Forecast;
use crate::engine::store::now_ms;
use crate::engine::Hub;
use crate::model::Tf;
use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::response::IntoResponse;
use axum::Json;
use serde::Deserialize;
use serde_json::{json, Value};
use std::sync::Arc;

#[derive(Deserialize, Default)]
pub struct HorizonQuery {
    #[serde(default)]
    pub interval: Option<String>,
    #[serde(default)]
    pub steps: Option<usize>,
    #[serde(default)]
    pub paths: Option<usize>,
    #[serde(default)]
    pub lookback: Option<usize>,
    #[serde(default)]
    pub block: Option<usize>,
    #[serde(default)]
    pub model: Option<String>,
    /// Rows in the density grid. `0` omits it, which is what an agent wants:
    /// a 60x192 float grid is 46KB of JSON that no language model can use.
    #[serde(default)]
    pub density: Option<usize>,
    /// Hindcast only: how many bars back to stand before forecasting.
    #[serde(default)]
    pub back: Option<usize>,
}

impl HorizonQuery {
    pub fn params(&self) -> Params {
        let d = Params::default();
        Params {
            // Bounded on every axis. These are the knobs that turn a
            // forecast endpoint into a way to pin the server's CPU.
            paths: self.paths.unwrap_or(d.paths).clamp(100, 5000),
            steps: self.steps.unwrap_or(d.steps).clamp(5, 240),
            lookback: self.lookback.unwrap_or(d.lookback).clamp(60, 2000),
            block: self.block.unwrap_or(d.block).clamp(1, 60),
            model: self.model.as_deref().and_then(Model::parse).unwrap_or(d.model),
        }
    }

    pub fn tf(&self) -> Tf {
        self.interval.as_deref().and_then(Tf::parse).unwrap_or(Tf::M1)
    }
}

#[derive(Deserialize, Default)]
pub struct ConditionBody {
    #[serde(default)]
    pub interval: Option<String>,
    #[serde(default)]
    pub steps: Option<usize>,
    #[serde(default)]
    pub density: Option<usize>,
    #[serde(flatten)]
    pub condition: Condition,
}

/// Round the arrays we send: a cloud quoted to seventeen significant figures
/// is three times the bytes and no more information.
fn round_series(v: &[f64], dp: i32) -> Vec<f64> {
    let m = 10f64.powi(dp);
    v.iter().map(|x| (x * m).round() / m).collect()
}

/// Standard base64. Twenty lines beats a dependency for one call site.
fn b64(data: &[u8]) -> String {
    const T: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(data.len().div_ceil(3) * 4);
    for c in data.chunks(3) {
        let b = [c[0], *c.get(1).unwrap_or(&0), *c.get(2).unwrap_or(&0)];
        let n = ((b[0] as u32) << 16) | ((b[1] as u32) << 8) | b[2] as u32;
        out.push(T[(n >> 18) as usize & 63] as char);
        out.push(T[(n >> 12) as usize & 63] as char);
        out.push(if c.len() > 1 { T[(n >> 6) as usize & 63] as char } else { '=' });
        out.push(if c.len() > 2 { T[n as usize & 63] as char } else { '=' });
    }
    out
}

fn decimals_for(price: f64) -> i32 {
    let a = price.abs();
    if a >= 1000.0 { 2 } else if a >= 10.0 { 4 } else { 6 }
}

fn body(hub: &Hub, sym: u16, name: &str, f: &Forecast) -> Value {
    let dp = decimals_for(f.origin);
    let step_ms = f.tf.ms();
    let times: Vec<i64> = (1..=f.params.steps).map(|i| f.origin_t + i as i64 * step_ms).collect();

    let names = ["p10", "p25", "p50", "p75", "p90"];
    let mut quantiles = serde_json::Map::new();
    for (i, n) in names.iter().enumerate() {
        if let Some(q) = f.quantiles.get(i) {
            quantiles.insert((*n).into(), json!(round_series(q, dp)));
        }
    }

    let (mean, sd, p05, p95) = terminal_stats(&f.terminal_sorted);
    let up = if f.terminal_sorted.is_empty() {
        f64::NAN
    } else {
        f.terminal_sorted.iter().filter(|x| **x > f.origin).count() as f64
            / f.terminal_sorted.len() as f64
    };

    let density = f.density.as_ref().map(|d| {
        // One byte per cell, base64. Each cell is already normalised to
        // [0,1] and feeds a colour ramp with 256 steps, so a byte is exactly
        // as much precision as anything downstream can use — and as JSON
        // numbers the same grid was 148KB a poll, against 13KB this way.
        let bytes: Vec<u8> =
            d.cells.iter().map(|c| (c.clamp(0.0, 1.0) * 255.0).round() as u8).collect();
        json!({
            "cols": d.cols,
            "rows": d.rows,
            "lo": d.lo,
            "hi": d.hi,
            // Column-major: all rows of step 0, then all rows of step 1.
            // Row 0 is the lowest price.
            "encoding": "u8_base64_column_major",
            "cells_b64": b64(&bytes),
        })
    });

    let mut out = json!({
        "symbol": name,
        "slug": to_slug(name),
        "interval": f.tf.label(),
        "generated_at": now_ms(),
        "origin": f.origin,
        "origin_t": f.origin_t,
        "steps": f.params.steps,
        "step_ms": step_ms,
        "times": times,
        "model": {
            "kind": f.params.model,
            "paths": f.params.paths,
            "block": f.params.block,
            "lookback_requested": f.params.lookback,
            "lookback_used": f.lookback_used,
            "description": match f.params.model {
                Model::FilteredBootstrap => "Filtered historical simulation. Each past return is divided by the volatility prevailing when it happened; blocks of those standardised residuals are resampled and chained, then re-inflated by a volatility that starts at today's level and follows an EWMA recursion forward. Keeps this instrument's real tails and skew while matching current conditions. Not a prediction of direction — zero drift is imposed by construction.",
                Model::BlockBootstrap => "Moving-block bootstrap of raw log returns. Inherits the real distribution but also the lookback window's average volatility rather than today's, which makes it overconfident across changing regimes. Kept for comparison.",
                Model::GbmEwma => "Geometric Brownian motion with an EWMA volatility estimate and zero drift. Symmetric and thin-tailed; kept as a comparison against the bootstrap.",
            },
        },
        "n_paths": f.n_paths,
        "quantiles": quantiles,
        "terminal": {
            "mean": (mean * 100.0).round() / 100.0,
            "sd": (sd * 100.0).round() / 100.0,
            "p05": p05,
            "p95": p95,
            "prob_above_origin": (up * 1000.0).round() / 1000.0,
        },
        "ghosts": f.ghosts.iter().map(|g| json!({
            "label": g.label,
            "terminal": g.terminal,
            "path": round_series(&g.path, dp),
        })).collect::<Vec<_>>(),
        "calibration": {
            "coverage_80": f.calibration.coverage_80,
            "crps": f.calibration.crps,
            "crps_pct": f.calibration.crps_pct,
            "median_error_pct": f.calibration.median_error_pct,
            "n": f.calibration.n,
            "pending": f.calibration.pending,
            "note": "Coverage is the fraction of realised prices that landed inside the 80% band; 0.80 is well calibrated, lower means overconfident. CRPS is the continuous ranked probability score, lower is better. Seeded by walking this symbol's own history, scoring each forecast against a bar it did not see.",
        },
        "drivers": drivers_for(hub, sym, f),
    });

    if let Some(d) = density {
        out["density"] = d;
    }
    if let Some(c) = &f.condition {
        out["condition"] = json!({
            "description": c.description,
            "probability": c.probability,
            "matched_paths": c.matched,
            "total_paths": c.total,
            "distribution_available": !c.too_thin,
            "note": if c.too_thin {
                "Too few paths matched for a conditional distribution; the probability is the answer, the shape is not."
            } else {
                "Quantiles and density below are conditional on this scenario."
            },
        });
    }
    out
}

/// Why the cloud looks the way it does. The same reason signals carry
/// evidence: an agent needs the *why*, not only the *what*, and a human
/// reading a widening cone deserves to know what widened it.
pub fn drivers_for(hub: &Hub, sym: u16, f: &Forecast) -> Vec<String> {
    let mut v = Vec::new();
    if let Some(st) = hub.state(sym, f.tf, 500) {
        v.push(format!("trend {} ({:.2})", st.trend.direction, st.trend.strength));
        if st.volatility.percentile.is_finite() {
            v.push(format!(
                "volatility {} at the {} percentile",
                st.volatility.direction,
                crate::engine::state::ordinal((st.volatility.percentile * 100.0).round() as i64)
            ));
        }
        v.push(format!("regime {}", st.regime));
    }
    if !f.terminal_sorted.is_empty() {
        let (_, sd, _, _) = terminal_stats(&f.terminal_sorted);
        if f.origin > 0.0 {
            v.push(format!(
                "terminal spread {:.2}% of price over {} bars",
                sd / f.origin * 100.0,
                f.params.steps
            ));
        }
    }
    v.push(format!("{} resampled returns", f.lookback_used));
    v
}

/// Where to cut the bar tail so that `train` ends on the anchor and
/// `actual` begins on the very next bar.
///
/// One subtraction, and the only place a hindcast can quietly cheat. Off by
/// one the wrong way and the model trains on a bar it is about to be scored
/// against, which inflates every number this endpoint produces and looks
/// entirely plausible on screen.
fn split_at(len: usize, back: usize) -> usize {
    len - back
}

fn no_history(name: &str, tf: Tf, have: usize) -> axum::response::Response {
    (
        StatusCode::SERVICE_UNAVAILABLE,
        Json(json!({
            "error": "not enough history to forecast",
            "symbol": name,
            "interval": tf.label(),
            "have": have,
            "need": 60,
        })),
    )
        .into_response()
}

pub async fn horizon(
    State(hub): State<Arc<Hub>>,
    Path(slug): Path<String>,
    Query(q): Query<HorizonQuery>,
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
    let tf = q.tf();
    let p = q.params();
    let rows = q.density.unwrap_or(0).min(512);

    let bars = hub.tail(id, tf, p.lookback + 2);
    let t0 = std::time::Instant::now();
    let computed = hub.horizon[id as usize]
        .forecast(&bars, tf, p, hub.horizon_seed(id), now_ms(), rows, None);
    hub.metrics.forecast.record_since(t0);
    match computed
    {
        Some(f) => Json(body(&hub, id, &name, &f)).into_response(),
        None => no_history(&name, tf, bars.len()),
    }
}

/// `/v1/horizon/{sym}/hindcast` — the same forecast, made in the past, drawn
/// over the bars that actually followed.
///
/// This is the one endpoint that can be checked by looking at it. Everything
/// else about a forecast asks to be taken on trust; this stands `back` bars
/// in the past, forecasts forward from there using only what was knowable
/// then, and hands back both the cone and what really happened inside it.
///
/// It deliberately does **not** go through `HorizonSlot`. That slot caches
/// one ensemble per symbol keyed on the latest bar, so a historical anchor
/// would invalidate it on every request and thrash the live chart's
/// forecast. Worse, `forecast` parks each new cone for scoring, and parking
/// a hindcast would feed the calibration record a window whose outcome is
/// already known — the coverage figure would start grading its own homework.
/// A hindcast gets a fresh ensemble, scores nothing, and leaves no trace.
pub async fn hindcast(
    State(hub): State<Arc<Hub>>,
    Path(slug): Path<String>,
    Query(q): Query<HorizonQuery>,
) -> impl IntoResponse {
    let name = from_slug(&slug);
    let Some(id) = hub.id_of(&name) else {
        return (StatusCode::NOT_FOUND, Json(json!({ "error": "unknown symbol", "requested": name })))
            .into_response();
    };
    let tf = q.tf();
    let p = q.params();
    let rows = q.density.unwrap_or(0).min(512);
    // Default to exactly one horizon back, so the window the forecast
    // covered has just closed and every step of it can be scored.
    let back = q.back.unwrap_or(p.steps).clamp(1, 2000);

    let bars = hub.tail(id, tf, p.lookback + 2 + back);
    if bars.len() <= back {
        return no_history(&name, tf, bars.len());
    }
    // Everything up to and including the anchor is what the forecast was
    // allowed to see. Everything after it is the answer sheet.
    let (train, actual) = bars.split_at(split_at(bars.len(), back));

    let t0 = std::time::Instant::now();
    let mut ens = Ensemble::new(p);
    // A different seed from the live slot, so a hindcast and a live forecast
    // of the same symbol are visibly independent draws rather than suspicious
    // twins.
    if !ens.simulate(train, tf, p, hub.horizon_seed(id) ^ 0x9E37_79B9) {
        return no_history(&name, tf, train.len());
    }
    hub.metrics.forecast.record_since(t0);

    let quantiles = ens.quantiles(&[0.1, 0.25, 0.5, 0.75, 0.9], &[]);
    let terminal_sorted = ens.terminal_sorted(&[]);
    let density = if rows > 0 { Some(ens.density(rows, &[])) } else { None };
    let ghosts = ens.ghosts(&[]);

    // --- the score -------------------------------------------------------
    let steps = p.steps;
    let n = actual.len().min(steps);
    let mut inside = 0usize;
    let mut path = Vec::with_capacity(n);
    for (k, b) in actual.iter().take(n).enumerate() {
        if b.c >= quantiles[0][k] && b.c <= quantiles[4][k] {
            inside += 1;
        }
        path.push(b.c);
    }
    let complete = n == steps;
    // Where the realised close landed in the predicted terminal distribution.
    // 50 is a forecast centred correctly; 2 or 98 is one that was surprised.
    // Only meaningful once the whole window has run.
    let landed = if complete && !terminal_sorted.is_empty() {
        let y = actual[n - 1].c;
        let below = terminal_sorted.partition_point(|&x| x < y);
        Some((below as f64 / terminal_sorted.len() as f64 * 100.0).round() as i64)
    } else {
        None
    };

    let f = Forecast {
        origin: ens.origin,
        origin_t: train[train.len() - 1].t,
        tf,
        params: p,
        lookback_used: ens.lookback_used,
        quantiles,
        terminal_sorted,
        ghosts,
        density,
        calibration: hub.horizon[id as usize].report(tf, p.model),
        n_paths: p.paths,
        condition: None,
    };

    let mut out = body(&hub, id, &name, &f);
    let dp = decimals_for(f.origin);
    let m = 10f64.powi(dp);
    out["hindcast"] = json!({
        "back": back,
        "scored": n,
        "complete": complete,
        "actual": path.iter().map(|x| (x * m).round() / m).collect::<Vec<_>>(),
        "inside_80_band": inside,
        "coverage": (inside as f64 / n.max(1) as f64 * 1000.0).round() / 1000.0,
        "landed_at_percentile": landed,
        "note": if complete {
            "The cone was built only from bars at or before origin_t. \
             `actual` is what happened next."
        } else {
            "The window has not finished yet, so only the bars so far are scored."
        },
    });
    Json(out).into_response()
}

pub async fn condition(
    State(hub): State<Arc<Hub>>,
    Path(slug): Path<String>,
    Json(b): Json<ConditionBody>,
) -> impl IntoResponse {
    let name = from_slug(&slug);
    let Some(id) = hub.id_of(&name) else {
        return (StatusCode::NOT_FOUND, Json(json!({ "error": "unknown symbol", "requested": name })))
            .into_response();
    };
    if b.condition.is_empty() {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({
                "error": "no condition given",
                "accepts": ["touches_above", "touches_below", "stays_above", "stays_below",
                            "ends_above", "ends_below"],
                "also": "within: how many bars ahead the condition must hold, default all of them",
                "example": { "touches_above": 102400, "within": 20 },
            })),
        )
            .into_response();
    }

    let tf = b.interval.as_deref().and_then(Tf::parse).unwrap_or(Tf::M1);
    let p = Params { steps: b.steps.unwrap_or(60).clamp(5, 240), ..Params::default() };
    let rows = b.density.unwrap_or(0).min(512);

    let bars = hub.tail(id, tf, p.lookback + 2);
    let t0 = std::time::Instant::now();
    let computed = hub.horizon[id as usize].forecast(
        &bars,
        tf,
        p,
        hub.horizon_seed(id),
        now_ms(),
        rows,
        Some(b.condition),
    );
    hub.metrics.forecast.record_since(t0);
    match computed {
        Some(f) => Json(body(&hub, id, &name, &f)).into_response(),
        None => no_history(&name, tf, bars.len()),
    }
}

/// Just the calibration block, for a dashboard that wants the score without
/// paying for a forecast.
pub async fn calibration(
    State(hub): State<Arc<Hub>>,
    Path(slug): Path<String>,
    Query(q): Query<HorizonQuery>,
) -> impl IntoResponse {
    let name = from_slug(&slug);
    let Some(id) = hub.id_of(&name) else {
        return (StatusCode::NOT_FOUND, Json(json!({ "error": "unknown symbol" }))).into_response();
    };
    let tf = q.tf();
    let rows = hub.horizon[id as usize].reports(tf);
    Json(json!({
        "symbol": name,
        "interval": tf.label(),
        "calibration": rows.iter().find(|(m, _)| *m == "filtered_bootstrap").map(|(_, r)| r),
        "by_model": rows.iter().map(|(m, r)| json!({ "model": m, "report": r })).collect::<Vec<_>>(),
        "note": "Coverage is the fraction of realised prices that landed inside the 80% band. 0.80 is well calibrated; below it the band is overconfident. CRPS is lower-is-better and cannot be gamed by widening the band.",
    }))
    .into_response()
}

/// Reusable by the MCP layer: the forecast as an English paragraph.
pub fn narrate(name: &str, f: &Forecast) -> String {
    if f.terminal_sorted.is_empty() {
        if let Some(c) = &f.condition {
            return if c.matched == 0 {
                format!(
                    "Of {} simulated paths for {name}, none {}. The probability is below {:.2}% — too rare for this ensemble to resolve, and there is no conditional distribution to describe.",
                    c.total,
                    c.description,
                    100.0 / c.total as f64
                )
            } else {
                format!(
                    "Only {} of {} simulated paths for {name} {} — a probability of about {:.2}%. That is too few to describe a conditional distribution from; the probability is the answer, the shape of it is not.",
                    c.matched,
                    c.total,
                    c.description,
                    c.probability * 100.0
                )
            };
        }
        return format!("No forecast available for {name}.");
    }
    let (mean, sd, p05, p95) = terminal_stats(&f.terminal_sorted);
    let up = f.terminal_sorted.iter().filter(|x| **x > f.origin).count() as f64
        / f.terminal_sorted.len() as f64;
    let horizon_ms = f.params.steps as i64 * f.tf.ms();
    let span = human_span(horizon_ms);

    let mut s = String::new();
    if let Some(c) = &f.condition {
        s.push_str(&format!(
            "{:.1}% of {} simulated paths for {name} {} ({} paths). Conditional on that: ",
            c.probability * 100.0,
            c.total,
            c.description,
            c.matched
        ));
    }
    s.push_str(&format!(
        "over the next {span} ({} bars of {}), the middle 80% of outcomes for {name} span {:.2} to {:.2}, \
against a last price of {:.2}. Median {:.2}, mean {:.2}, spread {:.2}% of price. \
{:.0}% of paths finish above where it is now.",
        f.params.steps,
        f.tf.label(),
        f.quantiles.first().map(|q| q[f.params.steps - 1]).unwrap_or(p05),
        f.quantiles.get(4).map(|q| q[f.params.steps - 1]).unwrap_or(p95),
        f.origin,
        f.quantiles.get(2).map(|q| q[f.params.steps - 1]).unwrap_or(mean),
        mean,
        sd / f.origin.max(1e-9) * 100.0,
        up * 100.0,
    ));

    let c = &f.calibration;
    if c.n > 0 {
        s.push_str(&format!(
            " Calibration on this symbol and interval: the 80% band has contained the realised price \
{:.0}% of the time over {} scored forecasts, mean CRPS {:.2} ({:.3}% of price). ",
            c.coverage_80 * 100.0,
            c.n,
            c.crps,
            c.crps_pct
        ));
        s.push_str(match c.coverage_80 {
            x if x >= 0.86 => "That is wider than it needs to be: the band is conservative.",
            x if x >= 0.74 => "That is close to the 80% it claims.",
            x if x > 0.0 => "That is below the 80% it claims: treat the band as overconfident.",
            _ => "",
        });
    } else {
        s.push_str(" No scored forecasts yet, so treat the band as unvalidated.");
    }
    s.push_str(" This is a distribution of outcomes consistent with recent behaviour, not a prediction of direction.");
    s
}

fn human_span(ms: i64) -> String {
    let m = ms / 60_000;
    if m < 60 {
        format!("{m} minutes")
    } else if m < 1440 {
        format!("{:.1} hours", m as f64 / 60.0)
    } else {
        format!("{:.1} days", m as f64 / 1440.0)
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn hindcast_split_does_not_leak_the_future() {
        // 100 bars, standing 10 back: the model may see 90 of them, the
        // last of which is the anchor, and is scored on the other 10.
        let bars: Vec<i64> = (0..100).collect();
        let (train, actual) = bars.split_at(super::split_at(bars.len(), 10));

        assert_eq!(train.len(), 90);
        assert_eq!(actual.len(), 10);
        // Contiguous, with nothing dropped and nothing shared.
        assert_eq!(*train.last().unwrap(), 89, "anchor is the last training bar");
        assert_eq!(actual[0], 90, "scoring starts on the bar after the anchor");
        assert!(!train.contains(&actual[0]), "no bar is both trained on and scored");
    }

    use super::b64;

    #[test]
    fn base64_matches_the_standard() {
        assert_eq!(b64(b""), "");
        assert_eq!(b64(b"f"), "Zg==");
        assert_eq!(b64(b"fo"), "Zm8=");
        assert_eq!(b64(b"foo"), "Zm9v");
        assert_eq!(b64(b"foob"), "Zm9vYg==");
        assert_eq!(b64(b"fooba"), "Zm9vYmE=");
        assert_eq!(b64(b"foobar"), "Zm9vYmFy");
        // Every byte value round-trips through the alphabet without panic.
        let all: Vec<u8> = (0..=255u8).collect();
        let e = b64(&all);
        assert_eq!(e.len(), 344);
        assert!(e.ends_with("=="));
    }
}
