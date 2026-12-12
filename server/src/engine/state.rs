//! The market state an agent reads instead of a picture.
//!
//! Everything here is derived from the same bars the chart draws, so when an
//! agent says "BTC is trending up with volatility in the 80th percentile",
//! the human looking at the chart is looking at the evidence for it. Nothing
//! is inferred from a model the chart does not show.
//!
//! Numbers first, then one English sentence assembled from them. The
//! sentence is for an agent to quote; the numbers are for it to reason with.

use super::indicators::{atr, ema, rsi};
use super::levels::{levels, Level};
use crate::model::{Bar, Tf};
use serde::Serialize;

#[derive(Serialize)]
pub struct Trend {
    /// "up", "down" or "flat".
    pub direction: &'static str,
    /// 0..1. How cleanly the move is holding its direction.
    pub strength: f64,
    /// EMA20 slope over the last 20 bars, as percent of price.
    pub slope_pct: f64,
    pub ema_fast: f64,
    pub ema_slow: f64,
    /// Price relative to the slow EMA, in percent.
    pub price_vs_slow_pct: f64,
}

#[derive(Serialize)]
pub struct Volatility {
    pub atr: f64,
    /// ATR as percent of price.
    pub atr_pct: f64,
    /// Where today's ATR sits in this window's history, 0..1.
    pub percentile: f64,
    /// "expanding", "contracting" or "steady".
    pub direction: &'static str,
}

#[derive(Serialize)]
pub struct Change {
    pub window: &'static str,
    pub pct: f64,
    pub from: f64,
}

#[derive(Serialize)]
pub struct Range {
    pub high: f64,
    pub low: f64,
    /// 0 at the low, 1 at the high.
    pub position: f64,
}

#[derive(Serialize)]
pub struct MarketState {
    pub symbol: String,
    pub interval: &'static str,
    pub price: f64,
    pub as_of: i64,
    pub bars_analysed: usize,
    pub trend: Trend,
    pub volatility: Volatility,
    pub momentum_rsi14: f64,
    pub regime: &'static str,
    pub changes: Vec<Change>,
    pub session_range: Range,
    pub levels: Vec<Level>,
    /// One sentence, built from the fields above.
    pub narrative: String,
}

fn last_finite(v: &[f64]) -> f64 {
    v.iter().rev().copied().find(|x| x.is_finite()).unwrap_or(f64::NAN)
}

/// Percent change over the most recent `ms` of the series. Walks back from
/// the newest bar rather than indexing by count, so a gappy series (a market
/// that was shut) still reports the right window.
fn change_over(bars: &[Bar], ms: i64, window: &'static str) -> Option<Change> {
    let last = bars.last()?;
    let cutoff = last.t - ms;
    if bars[0].t > cutoff {
        return None; // we do not hold enough history to claim this window
    }
    let i = bars.partition_point(|b| b.t < cutoff);
    let from = bars.get(i.min(bars.len() - 1))?.o;
    if !(from.is_finite() && from != 0.0) {
        return None;
    }
    Some(Change {
        window,
        pct: ((last.c - from) / from * 10_000.0).round() / 100.0,
        from,
    })
}

impl MarketState {
    pub fn compute(symbol: &str, tf: Tf, bars: &[Bar]) -> Option<MarketState> {
        if bars.len() < 30 {
            return None;
        }
        let last = *bars.last()?;
        let price = last.c;
        if !(price.is_finite() && price > 0.0) {
            return None;
        }
        let closes: Vec<f64> = bars.iter().map(|b| b.c).collect();

        // ---- trend ------------------------------------------------------
        let e_fast = ema(&closes, 20);
        let e_slow = ema(&closes, 50);
        let fast = last_finite(&e_fast);
        let slow = last_finite(&e_slow);
        let a_series = atr(bars, 14);
        let a = last_finite(&a_series);

        // Slope of the fast EMA over 20 bars, as a percentage of price.
        let back = e_fast.len().saturating_sub(21);
        let prev_fast = e_fast.get(back).copied().filter(|x| x.is_finite()).unwrap_or(fast);
        let slope_pct = if fast.is_finite() && prev_fast != 0.0 {
            (fast - prev_fast) / prev_fast * 100.0
        } else {
            0.0
        };

        // Strength: how far the EMAs have separated, measured in ATR. One ATR
        // of separation is a decisive trend; a tenth of one is noise. Using
        // ATR rather than a percentage keeps the scale comparable between a
        // calm week and a violent one.
        let sep = if a.is_finite() && a > 0.0 { (fast - slow).abs() / a } else { 0.0 };
        let strength = (sep / 1.5).clamp(0.0, 1.0);
        let direction = if !fast.is_finite() || !slow.is_finite() || strength < 0.15 {
            "flat"
        } else if fast > slow {
            "up"
        } else {
            "down"
        };

        // ---- volatility -------------------------------------------------
        let atr_pct: Vec<f64> = a_series
            .iter()
            .zip(&closes)
            .map(|(x, c)| if x.is_finite() && *c > 0.0 { x / c * 100.0 } else { f64::NAN })
            .collect();
        let cur_pct = last_finite(&atr_pct);
        let finite: Vec<f64> = atr_pct.iter().copied().filter(|x| x.is_finite()).collect();
        let percentile = if finite.len() > 5 && cur_pct.is_finite() {
            finite.iter().filter(|x| **x <= cur_pct).count() as f64 / finite.len() as f64
        } else {
            f64::NAN
        };
        // Compare the recent average ATR with the one before it: the level
        // alone does not say whether vol is arriving or leaving.
        let n = finite.len();
        let vol_dir = if n >= 40 {
            let recent: f64 = finite[n - 10..].iter().sum::<f64>() / 10.0;
            let base: f64 = finite[n - 40..n - 10].iter().sum::<f64>() / 30.0;
            if recent > base * 1.2 {
                "expanding"
            } else if recent < base * 0.8 {
                "contracting"
            } else {
                "steady"
            }
        } else {
            "steady"
        };

        // ---- momentum ---------------------------------------------------
        let r = last_finite(&rsi(&closes, 14));

        // ---- regime -----------------------------------------------------
        // Order matters: a violent market that also happens to be trending is
        // more usefully described as volatile, because that is what changes
        // how you would act in it.
        let hot = percentile.is_finite() && percentile > 0.8;
        let cold = percentile.is_finite() && percentile < 0.2;
        let regime = if hot && strength < 0.5 {
            "volatile"
        } else if strength > 0.6 {
            "trending"
        } else if cold {
            "quiet"
        } else {
            "ranging"
        };

        // ---- changes and range ------------------------------------------
        let mut changes = Vec::new();
        for (ms, label) in [
            (3_600_000i64, "1h"),
            (14_400_000, "4h"),
            (86_400_000, "24h"),
            (604_800_000, "7d"),
        ] {
            if let Some(c) = change_over(bars, ms, label) {
                changes.push(c);
            }
        }

        // The visible window's own range, which is what the chart shows.
        let (mut hi, mut lo) = (f64::MIN, f64::MAX);
        for b in bars {
            if b.h > hi { hi = b.h }
            if b.l < lo { lo = b.l }
        }
        let position = if hi > lo { ((price - lo) / (hi - lo)).clamp(0.0, 1.0) } else { 0.5 };

        let ls = levels(bars, 6);

        let st = MarketState {
            symbol: symbol.to_string(),
            interval: tf.label(),
            price,
            as_of: last.t,
            bars_analysed: bars.len(),
            trend: Trend {
                direction,
                strength: (strength * 100.0).round() / 100.0,
                slope_pct: (slope_pct * 1000.0).round() / 1000.0,
                ema_fast: fast,
                ema_slow: slow,
                price_vs_slow_pct: if slow.is_finite() && slow != 0.0 {
                    ((price - slow) / slow * 10_000.0).round() / 100.0
                } else {
                    f64::NAN
                },
            },
            volatility: Volatility {
                atr: a,
                atr_pct: (cur_pct * 1000.0).round() / 1000.0,
                percentile: (percentile * 100.0).round() / 100.0,
                direction: vol_dir,
            },
            momentum_rsi14: (r * 10.0).round() / 10.0,
            regime,
            changes,
            session_range: Range { high: hi, low: lo, position: (position * 100.0).round() / 100.0 },
            levels: ls,
            narrative: String::new(),
        };
        let narrative = st.describe();
        Some(MarketState { narrative, ..st })
    }

    /// One sentence an agent can quote verbatim. Assembled from the fields,
    /// never from anything the fields do not say.
    fn describe(&self) -> String {
        let mut s = String::with_capacity(256);
        let d = self
            .changes
            .iter()
            .find(|c| c.window == "24h")
            .or_else(|| self.changes.first());

        s.push_str(&format!("{} is at {}", self.symbol, fmt(self.price)));
        if let Some(c) = d {
            let word = if c.pct > 0.0 { "up" } else if c.pct < 0.0 { "down" } else { "flat" };
            s.push_str(&format!(", {word} {:.2}% over {}", c.pct.abs(), c.window));
        }
        s.push('.');

        // Trend direction and where price sits are two separate facts, and
        // they disagree often: a trend can be up while price has pulled back
        // under the slow EMA. Reporting the second from the first produced
        // "price -1.37% above the EMA", which is nonsense.
        let (side, dist) = if self.trend.price_vs_slow_pct.is_finite() {
            (
                if self.trend.price_vs_slow_pct >= 0.0 { "above" } else { "below" },
                self.trend.price_vs_slow_pct.abs(),
            )
        } else {
            ("at", 0.0)
        };
        s.push_str(&match self.trend.direction {
            "flat" => format!(
                " On the {} there is no clear trend; the EMAs are tangled, with price {dist:.2}% {side} the 50-bar EMA.",
                self.interval
            ),
            d => format!(
                " On the {} the trend is {d}, strength {:.2}, with price {dist:.2}% {side} the 50-bar EMA.",
                self.interval, self.trend.strength
            ),
        });

        if self.volatility.percentile.is_finite() {
            s.push_str(&format!(
                " Volatility is {} and {}, ATR {:.2}% of price, {} percentile of this window.",
                vol_word(self.volatility.percentile),
                self.volatility.direction,
                self.volatility.atr_pct,
                ordinal((self.volatility.percentile * 100.0).round() as i64)
            ));
        }

        if self.momentum_rsi14.is_finite() {
            let m = if self.momentum_rsi14 >= 70.0 {
                " RSI is overbought at"
            } else if self.momentum_rsi14 <= 30.0 {
                " RSI is oversold at"
            } else {
                " RSI is neutral at"
            };
            s.push_str(&format!("{m} {:.0}.", self.momentum_rsi14));
        }

        s.push_str(&format!(
            " Price sits {:.0}% up the window's {} to {} range.",
            self.session_range.position * 100.0,
            fmt(self.session_range.low),
            fmt(self.session_range.high)
        ));

        let sup = self.levels.iter().filter(|l| l.kind == "support").min_by(|a, b| {
            a.distance_pct.abs().partial_cmp(&b.distance_pct.abs()).unwrap()
        });
        let res = self.levels.iter().filter(|l| l.kind == "resistance").min_by(|a, b| {
            a.distance_pct.abs().partial_cmp(&b.distance_pct.abs()).unwrap()
        });
        match (sup, res) {
            (Some(a), Some(b)) => s.push_str(&format!(
                " Nearest support {} ({:.2}% away, {} touches), nearest resistance {} ({:.2}% away, {} touches).",
                fmt(a.price), a.distance_pct.abs(), a.touches,
                fmt(b.price), b.distance_pct.abs(), b.touches
            )),
            (Some(a), None) => s.push_str(&format!(
                " Nearest support {} ({:.2}% away); no resistance in this window.",
                fmt(a.price), a.distance_pct.abs()
            )),
            (None, Some(b)) => s.push_str(&format!(
                " Nearest resistance {} ({:.2}% away); no support in this window.",
                fmt(b.price), b.distance_pct.abs()
            )),
            (None, None) => {}
        }
        s.push_str(&format!(" Regime: {}.", self.regime));
        s
    }
}

/// "1st", "2nd", "3rd", "11th". Said out loud in a narrative an agent
/// reads back to a person, so "1th percentile" is not good enough.
pub fn ordinal(n: i64) -> String {
    let suffix = match (n % 100, n % 10) {
        (11..=13, _) => "th",
        (_, 1) => "st",
        (_, 2) => "nd",
        (_, 3) => "rd",
        _ => "th",
    };
    format!("{n}{suffix}")
}

fn vol_word(p: f64) -> &'static str {
    if p > 0.85 { "high" } else if p > 0.6 { "elevated" } else if p < 0.15 { "very low" } else if p < 0.4 { "low" } else { "average" }
}

/// Significant-figure-ish formatting: an asset trading at 0.38 needs more
/// decimals than one trading at 101,000.
fn fmt(x: f64) -> String {
    if !x.is_finite() {
        return "n/a".into();
    }
    let a = x.abs();
    if a >= 1000.0 {
        format!("{x:.0}")
    } else if a >= 10.0 {
        format!("{x:.2}")
    } else if a >= 0.1 {
        format!("{x:.4}")
    } else {
        format!("{x:.6}")
    }
}

#[cfg(test)]
mod ordinal_tests {
    use super::ordinal;

    #[test]
    fn ordinals_read_correctly() {
        let got: Vec<String> = [0, 1, 2, 3, 4, 11, 12, 13, 21, 22, 23, 100, 101, 111]
            .iter()
            .map(|n| ordinal(*n))
            .collect();
        assert_eq!(
            got,
            [
                "0th", "1st", "2nd", "3rd", "4th", "11th", "12th", "13th", "21st", "22nd",
                "23rd", "100th", "101st", "111th"
            ]
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn series(f: impl Fn(usize) -> f64, n: usize) -> Vec<Bar> {
        (0..n)
            .map(|i| {
                let c = f(i);
                Bar { t: i as i64 * 60_000, o: c, h: c * 1.001, l: c * 0.999, c, v: 1.0 }
            })
            .collect()
    }

    #[test]
    fn uptrend_is_called_up() {
        let b = series(|i| 100.0 + i as f64 * 0.5, 300);
        let s = MarketState::compute("TEST", Tf::M1, &b).expect("enough bars");
        assert_eq!(s.trend.direction, "up", "{}", s.narrative);
        assert!(s.trend.slope_pct > 0.0);
        assert!(s.session_range.position > 0.9, "price should be at the top of the range");
        assert!(s.narrative.contains("TEST"));
    }

    #[test]
    fn downtrend_is_called_down() {
        let b = series(|i| 1000.0 - i as f64 * 1.5, 300);
        let s = MarketState::compute("TEST", Tf::M1, &b).unwrap();
        assert_eq!(s.trend.direction, "down", "{}", s.narrative);
        assert!(s.session_range.position < 0.1);
    }

    #[test]
    fn flat_noise_is_not_a_trend() {
        let b = series(|i| 100.0 + ((i % 7) as f64 - 3.0) * 0.01, 300);
        let s = MarketState::compute("TEST", Tf::M1, &b).unwrap();
        assert_eq!(s.trend.direction, "flat", "{}", s.narrative);
    }

    #[test]
    fn change_windows_are_only_claimed_when_held() {
        // 300 one-minute bars is five hours: 1h and 4h are available, 24h is not.
        let b = series(|i| 100.0 + i as f64 * 0.1, 300);
        let s = MarketState::compute("TEST", Tf::M1, &b).unwrap();
        let have: Vec<&str> = s.changes.iter().map(|c| c.window).collect();
        assert!(have.contains(&"1h"), "{have:?}");
        assert!(have.contains(&"4h"), "{have:?}");
        assert!(!have.contains(&"24h"), "must not invent a 24h figure: {have:?}");
    }

    #[test]
    fn percentile_and_rsi_stay_in_bounds() {
        let b = series(|i| 100.0 + (i as f64 * 0.2).sin() * 5.0, 400);
        let s = MarketState::compute("TEST", Tf::M1, &b).unwrap();
        assert!((0.0..=1.0).contains(&s.volatility.percentile), "{}", s.volatility.percentile);
        assert!((0.0..=100.0).contains(&s.momentum_rsi14));
        assert!(["trending", "ranging", "volatile", "quiet"].contains(&s.regime));
    }

    #[test]
    fn too_few_bars_is_none_not_a_guess() {
        assert!(MarketState::compute("TEST", Tf::M1, &series(|_| 1.0, 10)).is_none());
    }

    #[test]
    fn narrative_never_mentions_absent_numbers() {
        let b = series(|i| 100.0 + i as f64 * 0.3, 300);
        let s = MarketState::compute("TEST", Tf::M1, &b).unwrap();
        assert!(!s.narrative.contains("NaN"), "{}", s.narrative);
        assert!(!s.narrative.contains("n/a"), "{}", s.narrative);
        assert!(!s.narrative.contains("24h"), "no 24h history here: {}", s.narrative);
    }
}
