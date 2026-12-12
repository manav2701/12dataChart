//! Per-symbol Horizon state: the cached ensemble and the calibration record.
//!
//! Kept apart from `Hub`'s bar store on purpose. The bar store is read on
//! every request and written on every tick, so it is an `RwLock` that nobody
//! holds for long. An ensemble is ~1MB and quantile extraction needs `&mut`
//! for its scratch column, so it gets its own `Mutex` and a recompute policy
//! that keeps the lock held for under a millisecond at a time.

use super::calibration::{Calibration, Report};
use super::horizon::{Condition, Density, Ensemble, Ghost, Model, Params};
use crate::model::{Bar, Tf};
use parking_lot::Mutex;

/// Minimum gap between recomputes for one symbol, in milliseconds. A bar
/// close forces one regardless; this only throttles tick-driven refreshes.
const MIN_GAP_MS: i64 = 1000;

pub struct HorizonState {
    ens: Ensemble,
    params: Params,
    tf: Tf,
    /// Timestamp of the bar the live ensemble starts from.
    origin_t: i64,
    /// Wall clock of the last recompute.
    computed_at: i64,
    ready: bool,
    /// One record per (timeframe, model). A forecast on the 1-minute chart
    /// says nothing about how the daily is doing, and the whole point of
    /// keeping the unfiltered bootstrap around is being able to show that
    /// its score is worse — which needs its own bucket, not a shared one.
    calib: [[Calibration; 3]; 7],
}

impl Default for HorizonState {
    fn default() -> Self {
        HorizonState {
            ens: Ensemble::new(Params::default()),
            params: Params::default(),
            tf: Tf::M1,
            origin_t: i64::MIN,
            computed_at: 0,
            ready: false,
            calib: std::array::from_fn(|_| std::array::from_fn(|_| Calibration::new())),
        }
    }
}

/// Everything one `/v1/horizon` response needs, extracted under one lock.
pub struct Forecast {
    pub origin: f64,
    pub origin_t: i64,
    pub tf: Tf,
    pub params: Params,
    pub lookback_used: usize,
    /// p10, p25, p50, p75, p90.
    pub quantiles: Vec<Vec<f64>>,
    pub terminal_sorted: Vec<f64>,
    pub ghosts: Vec<Ghost>,
    pub density: Option<Density>,
    pub calibration: Report,
    /// Paths behind this forecast: the whole ensemble, or the conditional
    /// subset.
    pub n_paths: usize,
    /// `None` for the unconditional forecast.
    pub condition: Option<ConditionResult>,
}

pub struct ConditionResult {
    pub probability: f64,
    pub matched: usize,
    pub total: usize,
    pub description: String,
    /// True when too few paths matched for the conditional distribution to
    /// mean anything. The probability is still reported — that is the
    /// answer — but the shape of the cloud behind it is not.
    pub too_thin: bool,
}

/// Below this many matching paths, a conditional distribution is noise
/// dressed as a forecast. Twenty of two thousand is already a 1% event; the
/// quantiles of twenty samples have no business being drawn as a band.
pub const MIN_CONDITIONAL_PATHS: usize = 20;

pub struct HorizonSlot(Mutex<HorizonState>);

impl Default for HorizonSlot {
    fn default() -> Self {
        HorizonSlot(Mutex::new(HorizonState::default()))
    }
}

impl HorizonSlot {
    /// Recompute if stale, then extract. `bars` must be the tail for `tf`.
    ///
    /// Returns `None` when there is not enough history to forecast honestly,
    /// which is a real answer and not an error.
    #[allow(clippy::too_many_arguments)]
    pub fn forecast(
        &self,
        bars: &[Bar],
        tf: Tf,
        params: Params,
        seed: u64,
        now: i64,
        want_density: usize,
        cond: Option<Condition>,
    ) -> Option<Forecast> {
        let mut st = self.0.lock();

        let last_t = bars.last()?.t;
        let shape_changed = st.params.paths != params.paths
            || st.params.steps != params.steps
            || st.params.lookback != params.lookback
            || st.params.block != params.block
            || st.params.model != params.model;
        let stale = !st.ready
            || st.tf != tf
            || st.origin_t != last_t
            || shape_changed
            || now - st.computed_at > MIN_GAP_MS * 30;

        if stale {
            if !st.ens.simulate(bars, tf, params, seed) {
                st.ready = false;
                return None;
            }
            st.params = params;
            st.tf = tf;
            st.origin_t = last_t;
            st.computed_at = now;
            st.ready = true;

            // Park this forecast for scoring. Only the unconditional one:
            // a conditional cloud is a different claim and is judged by
            // whether the condition itself happened, which `settle` cannot
            // see. Recording it would quietly corrupt the coverage number.
            let qs = st.ens.quantiles(&[0.1, 0.5, 0.9], &[]);
            let term = st.ens.terminal_sorted(&[]);
            let h = params.steps;
            let expiry = last_t + (h as i64) * tf.ms();
            let (lo, med, hi) = (qs[0][h - 1], qs[1][h - 1], qs[2][h - 1]);
            st.calib[tf.idx()][params.model.idx()].record(expiry, lo, hi, med, &term);
        }

        let idx = match cond {
            Some(c) if !c.is_empty() => st.ens.filter(&c),
            _ => Vec::new(),
        };
        let total = st.params.paths;
        let condition = cond.filter(|c| !c.is_empty()).map(|c| ConditionResult {
            // Four decimals, not three: a 1-in-2000 event is a real answer
            // and rounding it to "0.0%" is not.
            probability: (idx.len() as f64 / total as f64 * 10_000.0).round() / 10_000.0,
            matched: idx.len(),
            total,
            description: c.describe(),
            too_thin: idx.len() < MIN_CONDITIONAL_PATHS,
        });
        // A condition almost nothing satisfies has a probability — that is
        // the answer — but no usable distribution behind it.
        if condition.as_ref().is_some_and(|c| c.too_thin) {
            return Some(Forecast {
                origin: st.ens.origin,
                origin_t: st.origin_t,
                tf,
                params: st.params,
                lookback_used: st.ens.lookback_used,
                quantiles: Vec::new(),
                terminal_sorted: Vec::new(),
                ghosts: Vec::new(),
                density: None,
                calibration: st.calib[tf.idx()][st.params.model.idx()].report(),
                n_paths: 0,
                condition,
            });
        }

        let quantiles = st.ens.quantiles(&[0.1, 0.25, 0.5, 0.75, 0.9], &idx);
        let terminal_sorted = st.ens.terminal_sorted(&idx);
        let ghosts = st.ens.ghosts(&idx);
        let density = if want_density > 0 { Some(st.ens.density(want_density, &idx)) } else { None };
        let n_paths = if idx.is_empty() { total } else { idx.len() };

        Some(Forecast {
            origin: st.ens.origin,
            origin_t: st.origin_t,
            tf,
            params: st.params,
            lookback_used: st.ens.lookback_used,
            quantiles,
            terminal_sorted,
            ghosts,
            density,
            calibration: st.calib[tf.idx()][st.params.model.idx()].report(),
            n_paths,
            condition,
        })
    }

    /// A bar closed: score whatever is now due, across every model, since a
    /// user may have flipped between them.
    pub fn settle(&self, tf: Tf, bar: &Bar) -> usize {
        let mut st = self.0.lock();
        let mut n = 0;
        for m in 0..3 {
            n += st.calib[tf.idx()][m].settle(bar.t, bar.c);
        }
        n
    }

    pub fn report(&self, tf: Tf, model: Model) -> Report {
        self.0.lock().calib[tf.idx()][model.idx()].report()
    }

    /// Every model's score side by side, which is the comparison worth
    /// putting on screen.
    pub fn reports(&self, tf: Tf) -> Vec<(&'static str, Report)> {
        let st = self.0.lock();
        Model::ALL.iter().map(|m| (m.label(), st.calib[tf.idx()][m.idx()].report())).collect()
    }

    /// Walk history forward, forecasting from each anchor and scoring against
    /// the bar that actually arrived `steps` later.
    ///
    /// This is how the calibration number is non-zero at the start of a demo
    /// instead of after an hour of waiting. It is honest: each forecast sees
    /// only the bars before its anchor and is judged against one it never
    /// saw. It is the same walk-forward evaluation you would run offline,
    /// just run at boot.
    pub fn backfill(&self, bars: &[Bar], tf: Tf, params: Params, seed: u64, anchors: usize) -> usize {
        let h = params.steps;
        // Each anchor needs a lookback behind it and a realised bar ahead.
        let first = params.lookback.min(bars.len()) + 1;
        if bars.len() < first + h + 2 || anchors == 0 {
            return 0;
        }
        let usable = bars.len() - first - h;
        // Anchors at least a horizon apart. Packing them four bars apart, as
        // an earlier version did, gave 136 forecasts over nine hours of one
        // stretch of history — overlapping windows reporting almost the same
        // outcome, which is a precise-looking number built on one sample.
        let stride = (usable / anchors).max(h);

        // The lock is taken per anchor, not around the loop.
        //
        // It used to wrap the whole thing, and the latency histogram caught
        // what that cost: tick-to-wire p99 was 491ms during the first forty
        // seconds of a process against a steady-state 144us. The ingest
        // loop calls `settle_horizon` on every bar close, which wants this
        // same mutex, so every closing bar queued behind a backfill holding
        // it across 120 simulations of 4,000 paths. Simulating outside the
        // lock and taking it only to record leaves it held for microseconds
        // at a time, and the boot stall disappears.
        let mut scratch = Ensemble::new(params);
        let mut n = 0;
        let mut k = first;
        while k + h < bars.len() {
            if scratch.simulate(&bars[..k], tf, params, seed ^ k as u64) {
                let qs = scratch.quantiles(&[0.1, 0.5, 0.9], &[]);
                let term = scratch.terminal_sorted(&[]);
                let realised = &bars[k + h - 1];
                let mut st = self.0.lock();
                let c = &mut st.calib[tf.idx()][params.model.idx()];
                c.record(realised.t, qs[0][h - 1], qs[2][h - 1], qs[1][h - 1], &term);
                n += c.settle(realised.t, realised.c);
            }
            k += stride;
        }
        n
    }
}
