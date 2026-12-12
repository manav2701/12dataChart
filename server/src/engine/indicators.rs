//! Indicators.
//!
//! Computed as a batch pass over a tail slice rather than as incremental
//! state machines. The deciding numbers: the longest slice we ever serve is
//! 5,000 bars and every indicator here is a single linear pass, so a full
//! recompute is tens of microseconds — far below the cost of serialising the
//! JSON around it. Incremental state would buy nothing and would add a
//! second place where a warmup bug can hide. The browser mirror in
//! `web/lib/indicators.ts` is the same algorithms, so the chart can change a
//! parameter without a round trip and still agree with what an agent reads.
//!
//! Warmup values are `f64::NAN`, which serde_json writes as `null`. The
//! client treats NaN as "no point here" and lifts the pen.

use crate::model::{Bar, Tf};
use serde::Serialize;

#[derive(Serialize)]
pub struct Line {
    pub name: String,
    pub values: Vec<f64>,
    /// Draw on the price axis ("price") or in its own pane ("oscillator").
    pub pane: &'static str,
}

/// One requested indicator, parsed from the `indicators=` query string.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Ind {
    Ema(usize),
    Sma(usize),
    Rsi(usize),
    Atr(usize),
    Bb(usize, f64),
    Vwap,
    Macd(usize, usize, usize),
}

impl Ind {
    /// `ema20`, `rsi14`, `bb20_2`, `macd12_26_9`, `vwap`.
    pub fn parse(s: &str) -> Option<Ind> {
        let s = s.trim().to_ascii_lowercase();
        if s == "vwap" {
            return Some(Ind::Vwap);
        }
        let split = s.find(|c: char| c.is_ascii_digit()).unwrap_or(s.len());
        let (kind, rest) = s.split_at(split);
        let nums: Vec<f64> = rest
            .split('_')
            .filter(|p| !p.is_empty())
            .filter_map(|p| p.parse::<f64>().ok())
            .collect();
        let n = |i: usize, d: f64| nums.get(i).copied().unwrap_or(d);
        Some(match kind {
            "ema" => Ind::Ema(n(0, 20.0).max(1.0) as usize),
            "sma" | "ma" => Ind::Sma(n(0, 20.0).max(1.0) as usize),
            "rsi" => Ind::Rsi(n(0, 14.0).max(2.0) as usize),
            "atr" => Ind::Atr(n(0, 14.0).max(1.0) as usize),
            "bb" | "bbands" => Ind::Bb(n(0, 20.0).max(2.0) as usize, n(1, 2.0)),
            "macd" => Ind::Macd(
                n(0, 12.0).max(1.0) as usize,
                n(1, 26.0).max(2.0) as usize,
                n(2, 9.0).max(1.0) as usize,
            ),
            _ => return None,
        })
    }

    /// Comma-separated list; unknown names are skipped rather than erroring,
    /// so an agent guessing a name still gets the rest of its request.
    pub fn parse_list(s: &str) -> Vec<Ind> {
        let mut out = Vec::new();
        for part in s.split(',') {
            if let Some(i) = Ind::parse(part) {
                if !out.contains(&i) {
                    out.push(i);
                }
            }
        }
        out
    }

    /// How many bars of history this indicator needs *behind* the window
    /// being returned, so that its first returned value is already correct.
    ///
    /// This is not cosmetic. VWAP is cumulative from the start of the UTC
    /// day: computed over a 300-bar slice it silently anchors at the start of
    /// that slice instead, and the number an agent reads is then a different
    /// quantity from the one on the chart — which is exactly the promise this
    /// whole API makes. Caught by diffing the two implementations; the chart
    /// holds 100,000 bars and was right, the API was wrong by 1.8%.
    pub fn warmup(self, tf: Tf) -> usize {
        match self {
            // Five time constants puts an EMA within ~0.7% of its converged
            // value, and the seeding SMA closes most of the rest.
            Ind::Ema(n) | Ind::Sma(n) => (n * 5).min(600),
            Ind::Rsi(n) | Ind::Atr(n) => (n * 6).min(600),
            Ind::Bb(n, _) => n * 2,
            Ind::Macd(f, s, g) => ((f.max(s) + g) * 5).min(900),
            // A full UTC day, so the session anchor is inside the window.
            // `tail` clamps this to whatever the ring actually holds.
            Ind::Vwap => (86_400_000 / tf.ms().max(1)) as usize + 1,
        }
    }

    pub fn compute(self, bars: &[Bar]) -> Vec<Line> {
        let c: Vec<f64> = bars.iter().map(|b| b.c).collect();
        match self {
            Ind::Ema(n) => vec![line(format!("ema{n}"), ema(&c, n), "price")],
            Ind::Sma(n) => vec![line(format!("sma{n}"), sma(&c, n), "price")],
            Ind::Rsi(n) => vec![line(format!("rsi{n}"), rsi(&c, n), "oscillator")],
            Ind::Atr(n) => vec![line(format!("atr{n}"), atr(bars, n), "oscillator")],
            Ind::Bb(n, k) => {
                let (m, u, l) = bbands(&c, n, k);
                vec![
                    line(format!("bb{n}_mid"), m, "price"),
                    line(format!("bb{n}_upper"), u, "price"),
                    line(format!("bb{n}_lower"), l, "price"),
                ]
            }
            Ind::Vwap => vec![line("vwap".into(), vwap(bars), "price")],
            Ind::Macd(f, s, g) => {
                let (m, sig, h) = macd(&c, f, s, g);
                vec![
                    line("macd".into(), m, "oscillator"),
                    line("macd_signal".into(), sig, "oscillator"),
                    line("macd_hist".into(), h, "oscillator"),
                ]
            }
        }
    }
}

fn line(name: String, values: Vec<f64>, pane: &'static str) -> Line {
    Line { name, values, pane }
}

const NAN: f64 = f64::NAN;

pub fn sma(v: &[f64], n: usize) -> Vec<f64> {
    let mut out = vec![NAN; v.len()];
    if n == 0 || v.len() < n {
        return out;
    }
    let mut sum: f64 = v[..n].iter().sum();
    out[n - 1] = sum / n as f64;
    for i in n..v.len() {
        sum += v[i] - v[i - n];
        out[i] = sum / n as f64;
    }
    out
}

/// Seeded with the first SMA, so the series does not depend on how much
/// history happens to be in the buffer.
pub fn ema(v: &[f64], n: usize) -> Vec<f64> {
    let mut out = vec![NAN; v.len()];
    if n == 0 || v.len() < n {
        return out;
    }
    let k = 2.0 / (n as f64 + 1.0);
    let mut e: f64 = v[..n].iter().sum::<f64>() / n as f64;
    out[n - 1] = e;
    for i in n..v.len() {
        e += (v[i] - e) * k;
        out[i] = e;
    }
    out
}

/// Wilder smoothing, the definition every charting package agrees on.
pub fn rsi(v: &[f64], n: usize) -> Vec<f64> {
    let mut out = vec![NAN; v.len()];
    if v.len() <= n || n == 0 {
        return out;
    }
    let (mut g, mut l) = (0.0f64, 0.0f64);
    for i in 1..=n {
        let d = v[i] - v[i - 1];
        if d >= 0.0 { g += d } else { l -= d }
    }
    g /= n as f64;
    l /= n as f64;
    out[n] = rsi_of(g, l);
    for i in n + 1..v.len() {
        let d = v[i] - v[i - 1];
        let (up, dn) = if d >= 0.0 { (d, 0.0) } else { (0.0, -d) };
        g = (g * (n as f64 - 1.0) + up) / n as f64;
        l = (l * (n as f64 - 1.0) + dn) / n as f64;
        out[i] = rsi_of(g, l);
    }
    out
}

#[inline]
fn rsi_of(gain: f64, loss: f64) -> f64 {
    if loss <= f64::EPSILON {
        if gain <= f64::EPSILON { 50.0 } else { 100.0 }
    } else {
        100.0 - 100.0 / (1.0 + gain / loss)
    }
}

pub fn true_range(b: &Bar, prev_close: f64) -> f64 {
    let a = b.h - b.l;
    let c = (b.h - prev_close).abs();
    let d = (b.l - prev_close).abs();
    a.max(c).max(d)
}

pub fn atr(bars: &[Bar], n: usize) -> Vec<f64> {
    let mut out = vec![NAN; bars.len()];
    if bars.len() <= n || n == 0 {
        return out;
    }
    let mut sum = 0.0;
    for i in 1..=n {
        sum += true_range(&bars[i], bars[i - 1].c);
    }
    let mut a = sum / n as f64;
    out[n] = a;
    for i in n + 1..bars.len() {
        a = (a * (n as f64 - 1.0) + true_range(&bars[i], bars[i - 1].c)) / n as f64;
        out[i] = a;
    }
    out
}

pub fn bbands(v: &[f64], n: usize, k: f64) -> (Vec<f64>, Vec<f64>, Vec<f64>) {
    let mid = sma(v, n);
    let mut up = vec![NAN; v.len()];
    let mut lo = vec![NAN; v.len()];
    if n == 0 || v.len() < n {
        return (mid, up, lo);
    }
    for i in n - 1..v.len() {
        let m = mid[i];
        let var = v[i + 1 - n..=i].iter().map(|x| (x - m) * (x - m)).sum::<f64>() / n as f64;
        let sd = var.sqrt();
        up[i] = m + k * sd;
        lo[i] = m - k * sd;
    }
    (mid, up, lo)
}

/// Session-anchored on the UTC day, which is the only session a 24/7 crypto
/// feed has. Resetting daily is what makes VWAP mean anything; a VWAP run
/// over the whole buffer is just a slow moving average.
pub fn vwap(bars: &[Bar]) -> Vec<f64> {
    let mut out = vec![NAN; bars.len()];
    const DAY: i64 = 86_400_000;
    let (mut pv, mut vol, mut day) = (0.0f64, 0.0f64, i64::MIN);
    for (i, b) in bars.iter().enumerate() {
        let d = b.t.div_euclid(DAY);
        if d != day {
            day = d;
            pv = 0.0;
            vol = 0.0;
        }
        let typical = (b.h + b.l + b.c) / 3.0;
        pv += typical * b.v;
        vol += b.v;
        out[i] = if vol > 0.0 { pv / vol } else { typical };
    }
    out
}

pub fn macd(v: &[f64], fast: usize, slow: usize, sig: usize) -> (Vec<f64>, Vec<f64>, Vec<f64>) {
    let f = ema(v, fast);
    let s = ema(v, slow);
    let m: Vec<f64> = f.iter().zip(&s).map(|(a, b)| a - b).collect();
    // The signal EMA must start where MACD becomes finite, not at index 0.
    let start = m.iter().position(|x| x.is_finite()).unwrap_or(m.len());
    let tail_sig = ema(&m[start.min(m.len())..], sig);
    let mut signal = vec![NAN; start.min(m.len())];
    signal.extend(tail_sig);
    signal.resize(m.len(), NAN);
    let hist: Vec<f64> = m.iter().zip(&signal).map(|(a, b)| a - b).collect();
    (m, signal, hist)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn bars(closes: &[f64]) -> Vec<Bar> {
        closes
            .iter()
            .enumerate()
            .map(|(i, &c)| Bar { t: i as i64 * 60_000, o: c, h: c + 1.0, l: c - 1.0, c, v: 10.0 })
            .collect()
    }

    #[test]
    fn sma_warmup_and_value() {
        let v = vec![1.0, 2.0, 3.0, 4.0];
        let s = sma(&v, 3);
        assert!(s[0].is_nan() && s[1].is_nan());
        assert_eq!(s[2], 2.0);
        assert_eq!(s[3], 3.0);
    }

    #[test]
    fn ema_flat_series_is_flat() {
        let v = vec![5.0; 50];
        let e = ema(&v, 10);
        assert!((e[49] - 5.0).abs() < 1e-9);
    }

    #[test]
    fn rsi_bounds_and_extremes() {
        let up: Vec<f64> = (0..60).map(|i| 100.0 + i as f64).collect();
        let r = rsi(&up, 14);
        assert!((r[59] - 100.0).abs() < 1e-6, "monotonic up must pin at 100");
        let dn: Vec<f64> = (0..60).map(|i| 200.0 - i as f64).collect();
        assert!(rsi(&dn, 14)[59].abs() < 1e-6, "monotonic down must pin at 0");
        for x in rsi(&bars(&up).iter().map(|b| b.c).collect::<Vec<_>>(), 14) {
            if x.is_finite() {
                assert!((0.0..=100.0).contains(&x));
            }
        }
    }

    #[test]
    fn atr_of_constant_range_equals_range() {
        let b = bars(&vec![100.0; 40]);
        let a = atr(&b, 14);
        assert!((a[39] - 2.0).abs() < 1e-9, "h-l is always 2");
    }

    #[test]
    fn vwap_resets_each_utc_day() {
        let mut b = bars(&[10.0, 10.0]);
        b[1].t = 86_400_000; // next day
        b[1].c = 20.0;
        b[1].h = 20.0;
        b[1].l = 20.0;
        let w = vwap(&b);
        assert!((w[1] - 20.0).abs() < 1e-9, "day 2 must not carry day 1");
    }

    #[test]
    fn macd_signal_starts_after_macd() {
        let v: Vec<f64> = (0..120).map(|i| 100.0 + (i as f64 * 0.1).sin()).collect();
        let (m, s, h) = macd(&v, 12, 26, 9);
        assert_eq!(m.len(), v.len());
        let first_m = m.iter().position(|x| x.is_finite()).unwrap();
        let first_s = s.iter().position(|x| x.is_finite()).unwrap();
        assert!(first_s > first_m, "signal cannot lead macd");
        assert!(h[119].is_finite());
    }

    #[test]
    fn parses_spec_strings() {
        assert_eq!(Ind::parse("ema20"), Some(Ind::Ema(20)));
        assert_eq!(Ind::parse("bb20_2.5"), Some(Ind::Bb(20, 2.5)));
        assert_eq!(Ind::parse("macd12_26_9"), Some(Ind::Macd(12, 26, 9)));
        assert_eq!(Ind::parse("vwap"), Some(Ind::Vwap));
        assert_eq!(Ind::parse("nonsense"), None);
        assert_eq!(Ind::parse_list("ema20,ema20,junk,rsi").len(), 2);
    }
}

#[cfg(test)]
mod warmup_tests {
    use super::*;

    #[test]
    fn vwap_asks_for_a_whole_day() {
        assert_eq!(Ind::Vwap.warmup(Tf::M1), 1441);
        assert_eq!(Ind::Vwap.warmup(Tf::H1), 25);
        assert_eq!(Ind::Vwap.warmup(Tf::D1), 2);
    }

    /// The regression this exists for: a VWAP computed over a short slice
    /// anchors at the start of the slice rather than at the UTC day, and
    /// silently returns a different quantity.
    #[test]
    fn vwap_over_a_short_slice_differs_from_the_anchored_one() {
        let day = 86_400_000i64;
        // 36 hours of hourly bars: the last 12 are inside the second UTC day.
        let bars: Vec<Bar> = (0..36)
            .map(|i| {
                let t = i as i64 * 3_600_000;
                let c = 100.0 + i as f64;
                Bar { t, o: c, h: c, l: c, c, v: 1.0 }
            })
            .collect();
        let full = vwap(&bars);
        let short = vwap(&bars[bars.len() - 3..]);
        let a = *full.last().unwrap();
        let b = *short.last().unwrap();
        assert!((a - b).abs() > 1.0, "short slice must NOT match: {a} vs {b}");

        // With the day's worth of warmup the indicator asks for, they agree.
        let need = Ind::Vwap.warmup(Tf::H1);
        let start = bars.len().saturating_sub(3 + need);
        let warmed = vwap(&bars[start..]);
        assert!(
            (a - *warmed.last().unwrap()).abs() < 1e-9,
            "warmed slice must match the full series"
        );
        // And it really did cross a day boundary, or the test proves nothing.
        assert_ne!(bars[0].t / day, bars[bars.len() - 1].t / day);
    }
}
