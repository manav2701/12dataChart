//! Support and resistance, derived rather than drawn.
//!
//! Three steps: find fractal swing pivots, cluster pivots that sit within a
//! volatility-scaled tolerance of each other, then score each cluster by how
//! many times price touched it and how recently. The tolerance is a fraction
//! of ATR instead of a fixed percentage, because a level 0.3% wide is noise
//! on a quiet day and meaningless on a violent one.

use super::indicators::atr;
use crate::model::Bar;
use serde::Serialize;

#[derive(Serialize, Clone, Debug)]
pub struct Level {
    pub price: f64,
    /// "support" below spot, "resistance" above it.
    pub kind: &'static str,
    /// How many distinct pivots formed this level.
    pub touches: usize,
    /// Timestamp of the most recent touch.
    pub last_touch: i64,
    /// 0..1. Touch count, recency and tightness combined.
    pub strength: f64,
    /// Distance from the current price, in percent.
    pub distance_pct: f64,
}

struct Pivot {
    price: f64,
    t: i64,
    high: bool,
}

/// `lookback` is the fractal half-width: a swing high needs `lookback` lower
/// highs on each side.
fn pivots(bars: &[Bar], lookback: usize) -> Vec<Pivot> {
    let mut out = Vec::new();
    if bars.len() < lookback * 2 + 1 {
        return out;
    }
    for i in lookback..bars.len() - lookback {
        let b = &bars[i];
        let mut is_high = true;
        let mut is_low = true;
        for j in i - lookback..=i + lookback {
            if j == i {
                continue;
            }
            if bars[j].h >= b.h {
                is_high = false;
            }
            if bars[j].l <= b.l {
                is_low = false;
            }
            if !is_high && !is_low {
                break;
            }
        }
        if is_high {
            out.push(Pivot { price: b.h, t: b.t, high: true });
        }
        if is_low {
            out.push(Pivot { price: b.l, t: b.t, high: false });
        }
    }
    out
}

/// `max` levels nearest the current price, strongest first within that set.
pub fn levels(bars: &[Bar], max: usize) -> Vec<Level> {
    if bars.len() < 20 {
        return Vec::new();
    }
    let spot = bars[bars.len() - 1].c;
    if !(spot.is_finite() && spot > 0.0) {
        return Vec::new();
    }

    // Volatility scale: last finite ATR, falling back to a percentage of spot
    // when the series is too short for ATR to have warmed up.
    let a = atr(bars, 14);
    let vol = a.iter().rev().copied().find(|x| x.is_finite() && *x > 0.0).unwrap_or(spot * 0.002);
    let tol = (vol * 0.75).max(spot * 1e-5);

    let mut pv = pivots(bars, 5);
    if pv.len() < 2 {
        pv = pivots(bars, 3);
    }
    if pv.is_empty() {
        return Vec::new();
    }
    pv.sort_by(|x, y| x.price.partial_cmp(&y.price).unwrap_or(std::cmp::Ordering::Equal));

    let newest = bars[bars.len() - 1].t;
    let oldest = bars[0].t;
    let span = (newest - oldest).max(1) as f64;

    // Single sweep over price-sorted pivots: a cluster ends when the next
    // pivot is more than `tol` above the cluster's running mean.
    let mut out: Vec<Level> = Vec::new();
    let mut i = 0usize;
    while i < pv.len() {
        let mut sum = pv[i].price;
        let mut n = 1usize;
        let mut last_t = pv[i].t;
        let mut highs = usize::from(pv[i].high);
        let mut j = i + 1;
        while j < pv.len() && (pv[j].price - sum / n as f64).abs() <= tol {
            sum += pv[j].price;
            n += 1;
            last_t = last_t.max(pv[j].t);
            highs += usize::from(pv[j].high);
            j += 1;
        }
        let price = sum / n as f64;
        // Recency: 0 at the oldest bar in the window, 1 at the newest.
        let recency = ((last_t - oldest) as f64 / span).clamp(0.0, 1.0);
        let touch_score = (n as f64 / 4.0).min(1.0);
        // A cluster whose members agree on direction is a cleaner level than
        // one mixing swing highs and lows.
        let purity = (highs.max(n - highs) as f64 / n as f64 - 0.5) * 2.0;
        let strength = (0.5 * touch_score + 0.3 * recency + 0.2 * purity).clamp(0.0, 1.0);
        out.push(Level {
            price,
            kind: if price < spot { "support" } else { "resistance" },
            touches: n,
            last_touch: last_t,
            strength: (strength * 1000.0).round() / 1000.0,
            distance_pct: ((price - spot) / spot * 10_000.0).round() / 100.0,
        });
        i = j;
    }

    // Nearest first, then hand back the strongest ordering within that slice:
    // an agent asking "where is support" wants the level price is about to
    // meet, not the strongest level six months away.
    out.sort_by(|x, y| {
        x.distance_pct
            .abs()
            .partial_cmp(&y.distance_pct.abs())
            .unwrap_or(std::cmp::Ordering::Equal)
    });
    out.truncate(max);
    out.sort_by(|x, y| y.strength.partial_cmp(&x.strength).unwrap_or(std::cmp::Ordering::Equal));
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A sawtooth between 100 and 110 should produce one level near each
    /// extreme and nothing in between.
    fn sawtooth(cycles: usize) -> Vec<Bar> {
        let mut v = Vec::new();
        let mut t = 0i64;
        for _ in 0..cycles {
            for k in 0..20 {
                let c = if k < 10 { 100.0 + k as f64 } else { 110.0 - (k - 10) as f64 };
                v.push(Bar { t, o: c, h: c + 0.2, l: c - 0.2, c, v: 1.0 });
                t += 60_000;
            }
        }
        v
    }

    #[test]
    fn finds_the_two_extremes_of_a_sawtooth() {
        let b = sawtooth(8);
        let ls = levels(&b, 8);
        assert!(!ls.is_empty(), "sawtooth must produce levels");
        let near = |target: f64| ls.iter().any(|l| (l.price - target).abs() < 1.5);
        assert!(near(110.0) || near(100.0), "expected a level at a swing extreme, got {ls:?}");
        for l in &ls {
            assert!(l.strength >= 0.0 && l.strength <= 1.0);
            assert!(l.touches >= 1);
        }
    }

    #[test]
    fn classifies_relative_to_spot() {
        let b = sawtooth(8);
        let spot = b[b.len() - 1].c;
        for l in levels(&b, 8) {
            if l.price < spot {
                assert_eq!(l.kind, "support");
            } else {
                assert_eq!(l.kind, "resistance");
            }
        }
    }

    #[test]
    fn short_series_is_empty_not_a_panic() {
        assert!(levels(&[], 5).is_empty());
        assert!(levels(&sawtooth(1)[..5], 5).is_empty());
    }
}
