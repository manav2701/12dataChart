//! Calibration — keeping score of our own forecasts.
//!
//! Anyone can draw a speculative cone on a chart. Almost nobody shows a live,
//! unflattering number for how often their cone was right, because the number
//! is usually embarrassing. That is exactly why it is worth showing: it is the
//! difference between a visualisation and a forecast.
//!
//! Two measures, both standard:
//!
//! * **Coverage.** Did the realised price land inside the 80% band? A
//!   well-calibrated model sits near 0.80. Above it, the cone is too wide and
//!   says nothing; below it, the cone is too confident.
//! * **CRPS**, the continuous ranked probability score, against the realised
//!   value. It rewards a distribution that is both sharp and right, so it
//!   cannot be gamed by widening the band — which coverage alone can be.
//!
//! Every emitted forecast is parked here with the bar it expires on. When
//! that bar closes, it is scored and the aggregate moves. Nothing is scored
//! early and nothing is scored twice.

use serde::Serialize;
use std::collections::VecDeque;

/// Terminal samples kept per forecast. 128 sorted values reproduce CRPS to
/// well under a percent of its own value and cost 512 bytes instead of 16KB.
const SAMPLE: usize = 128;
/// Scored forecasts kept for the rolling aggregate.
const WINDOW: usize = 1000;
/// Unscored forecasts allowed to queue before the oldest is dropped. A
/// horizon of 60 bars at the fastest timeframe cannot need more than this,
/// and the cap stops a stalled feed from growing the queue without bound.
const MAX_PENDING: usize = 512;

struct Pending {
    /// Bar timestamp at which this forecast is judged.
    expiry: i64,
    lo80: f64,
    hi80: f64,
    median: f64,
    /// Sorted terminal sample.
    sample: Vec<f32>,
}

struct Scored {
    covered: bool,
    crps: f64,
    /// CRPS as a fraction of the realised price, so symbols trading at
    /// 100,000 and at 2.41 can be compared and averaged.
    crps_rel: f64,
    err_rel: f64,
}

#[derive(Serialize, Clone, Copy, Debug, Default)]
pub struct Report {
    /// Fraction of realised prices that fell inside the 80% band.
    pub coverage_80: f64,
    /// Mean CRPS in price units.
    pub crps: f64,
    /// Mean CRPS as a percentage of price.
    pub crps_pct: f64,
    /// Mean absolute error of the median forecast, as a percentage of price.
    pub median_error_pct: f64,
    /// Forecasts scored so far.
    pub n: usize,
    /// Forecasts emitted but not yet due.
    pub pending: usize,
}

#[derive(Default)]
pub struct Calibration {
    pending: VecDeque<Pending>,
    scored: VecDeque<Scored>,
}

impl Calibration {
    pub fn new() -> Self {
        Calibration::default()
    }

    /// Park a forecast to be judged when `expiry` closes.
    ///
    /// `terminal_sorted` is the ensemble's terminal column, ascending.
    pub fn record(&mut self, expiry: i64, lo80: f64, hi80: f64, median: f64, terminal_sorted: &[f64]) {
        if terminal_sorted.is_empty() || !lo80.is_finite() || !hi80.is_finite() {
            return;
        }
        // Never queue two forecasts for the same expiry: on a restart or a
        // double recompute that would double-count one outcome.
        if self.pending.iter().any(|p| p.expiry == expiry) {
            return;
        }
        let n = terminal_sorted.len();
        let mut sample = Vec::with_capacity(SAMPLE.min(n));
        for i in 0..SAMPLE.min(n) {
            let k = ((i as f64 + 0.5) / SAMPLE.min(n) as f64 * n as f64) as usize;
            sample.push(terminal_sorted[k.min(n - 1)] as f32);
        }
        if self.pending.len() >= MAX_PENDING {
            self.pending.pop_front();
        }
        self.pending.push_back(Pending { expiry, lo80, hi80, median, sample });
    }

    /// A bar closed. Score every forecast that is now due.
    ///
    /// Returns how many were scored, so the caller can log a jump rather than
    /// wonder where the numbers came from.
    pub fn settle(&mut self, bar_t: i64, realised: f64) -> usize {
        if !realised.is_finite() {
            return 0;
        }
        let mut n = 0;
        while let Some(front) = self.pending.front() {
            if front.expiry > bar_t {
                break;
            }
            let p = self.pending.pop_front().unwrap();
            let crps = crps(&p.sample, realised);
            let denom = realised.abs().max(1e-9);
            if self.scored.len() == WINDOW {
                self.scored.pop_front();
            }
            self.scored.push_back(Scored {
                covered: realised >= p.lo80 && realised <= p.hi80,
                crps,
                crps_rel: crps / denom,
                err_rel: (p.median - realised).abs() / denom,
            });
            n += 1;
        }
        n
    }

    pub fn report(&self) -> Report {
        let n = self.scored.len();
        if n == 0 {
            return Report { pending: self.pending.len(), ..Default::default() };
        }
        let f = n as f64;
        let covered = self.scored.iter().filter(|s| s.covered).count() as f64;
        let crps = self.scored.iter().map(|s| s.crps).sum::<f64>() / f;
        let crps_rel = self.scored.iter().map(|s| s.crps_rel).sum::<f64>() / f;
        let err = self.scored.iter().map(|s| s.err_rel).sum::<f64>() / f;
        Report {
            coverage_80: round3(covered / f),
            crps: round3(crps),
            crps_pct: round3(crps_rel * 100.0),
            median_error_pct: round3(err * 100.0),
            n,
            pending: self.pending.len(),
        }
    }
}

fn round3(x: f64) -> f64 {
    (x * 1000.0).round() / 1000.0
}

/// CRPS of an ensemble forecast against one realised value.
///
/// `CRPS = E|X - y| - 0.5 E|X - X'|`. The second expectation would be
/// O(n²) computed directly; on a sorted sample it collapses to a single
/// weighted pass, which is the only reason this is cheap enough to run on
/// every settled forecast.
pub fn crps(sorted: &[f32], y: f64) -> f64 {
    let n = sorted.len();
    if n == 0 {
        return f64::NAN;
    }
    let nf = n as f64;
    let mut e_xy = 0.0;
    let mut e_xx = 0.0;
    for (i, &x) in sorted.iter().enumerate() {
        let x = x as f64;
        e_xy += (x - y).abs();
        // Σ (2i - n - 1) x_(i) with i one-indexed.
        e_xx += ((2 * (i + 1)) as f64 - nf - 1.0) * x;
    }
    e_xy / nf - e_xx / (nf * nf)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample(vals: &[f64]) -> Vec<f32> {
        let mut v: Vec<f32> = vals.iter().map(|x| *x as f32).collect();
        v.sort_by(f32::total_cmp);
        v
    }

    #[test]
    fn crps_of_a_point_forecast_is_the_absolute_error() {
        // A degenerate ensemble that is certain: CRPS collapses to |x - y|.
        let s = sample(&[100.0; 64]);
        assert!((crps(&s, 103.0) - 3.0).abs() < 1e-6);
        assert!((crps(&s, 100.0)).abs() < 1e-6);
    }

    #[test]
    fn crps_rewards_sharpness_when_both_are_centred() {
        let tight = sample(&(0..200).map(|i| 100.0 + (i as f64 - 100.0) * 0.01).collect::<Vec<_>>());
        let wide = sample(&(0..200).map(|i| 100.0 + (i as f64 - 100.0) * 0.10).collect::<Vec<_>>());
        let y = 100.0;
        assert!(crps(&tight, y) < crps(&wide, y), "a sharper correct forecast must score better");
    }

    #[test]
    fn crps_punishes_a_sharp_wrong_forecast() {
        let tight = sample(&[100.0; 200]);
        let wide = sample(&(0..200).map(|i| 100.0 + (i as f64 - 100.0) * 0.10).collect::<Vec<_>>());
        let y = 108.0; // outside the tight forecast entirely
        assert!(crps(&wide, y) < crps(&tight, y), "being confidently wrong must score worse");
    }

    #[test]
    fn nothing_is_scored_before_it_is_due() {
        let mut c = Calibration::new();
        c.record(1_000, 90.0, 110.0, 100.0, &[90.0, 100.0, 110.0]);
        assert_eq!(c.settle(999, 100.0), 0);
        assert_eq!(c.report().n, 0);
        assert_eq!(c.report().pending, 1);
        assert_eq!(c.settle(1_000, 100.0), 1);
        assert_eq!(c.report().n, 1);
        assert_eq!(c.report().pending, 0);
        // And not scored twice.
        assert_eq!(c.settle(2_000, 100.0), 0);
        assert_eq!(c.report().n, 1);
    }

    #[test]
    fn duplicate_expiries_are_ignored() {
        let mut c = Calibration::new();
        c.record(500, 90.0, 110.0, 100.0, &[100.0]);
        c.record(500, 80.0, 120.0, 100.0, &[100.0]);
        assert_eq!(c.report().pending, 1);
    }

    #[test]
    fn coverage_counts_what_landed_inside_the_band() {
        let mut c = Calibration::new();
        let s: Vec<f64> = (0..100).map(|i| 90.0 + i as f64 * 0.2).collect();
        for (k, (y, inside)) in [(100.0, true), (100.0, true), (100.0, true), (200.0, false)]
            .iter()
            .enumerate()
        {
            c.record(k as i64 + 1, 95.0, 105.0, 100.0, &s);
            c.settle(k as i64 + 1, *y);
            let _ = inside;
        }
        let r = c.report();
        assert_eq!(r.n, 4);
        assert!((r.coverage_80 - 0.75).abs() < 1e-9, "got {}", r.coverage_80);
        assert!(r.crps > 0.0 && r.crps_pct > 0.0);
    }

    #[test]
    fn a_well_specified_model_lands_near_eighty_percent() {
        // Draw the "realised" value from the same distribution the forecast
        // describes. Coverage must then sit near 0.80, which is the property
        // the whole display is claiming.
        let mut c = Calibration::new();
        let mut s = 99u64;
        let mut rnd = || {
            s = s.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
            ((s >> 33) as f64 / (1u64 << 31) as f64) - 1.0 // -1..1, roughly uniform
        };
        let ens: Vec<f64> = (0..400).map(|i| 100.0 + (i as f64 / 399.0) * 2.0 - 1.0).collect();
        let lo = 100.0 - 0.8; // 10th and 90th percentile of a uniform(-1,1)
        let hi = 100.0 + 0.8;
        for k in 0..1500i64 {
            c.record(k + 1, lo, hi, 100.0, &ens);
            c.settle(k + 1, 100.0 + rnd());
        }
        let cov = c.report().coverage_80;
        assert!((cov - 0.80).abs() < 0.05, "coverage {cov} should be near 0.80");
    }

    #[test]
    fn the_scored_window_is_bounded() {
        let mut c = Calibration::new();
        for k in 0..(WINDOW as i64 + 500) {
            c.record(k + 1, 95.0, 105.0, 100.0, &[100.0]);
            c.settle(k + 1, 100.0);
        }
        assert_eq!(c.report().n, WINDOW);
    }
}
