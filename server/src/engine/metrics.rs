//! Latency measurement, built in rather than bolted on.
//!
//! A charting app whose pitch is speed should be able to prove it on
//! stage, with numbers taken from the running process rather than from a
//! benchmark run once on a laptop. So every path that matters records into
//! a histogram here, and `/v1/metrics` serves the percentiles live.
//!
//! The histogram is a cut-down HDR: exact counts below 16µs, then four
//! buckets per octave, which bounds the error on any percentile at about
//! 12% while costing one relaxed atomic add per observation. That matters
//! because the thing being measured is sometimes 40µs — an instrument that
//! takes a lock, or allocates, or grabs a timestamp twice, would be
//! measuring itself.

use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Instant;

/// Enough for 1µs to about 70 seconds.
const BUCKETS: usize = 112;
/// Below this, every microsecond gets its own bucket.
const EXACT: u64 = 16;

/// Which bucket a microsecond value lands in.
fn bucket_of(v: u64) -> usize {
    if v < EXACT {
        return v as usize;
    }
    let oct = 63 - v.leading_zeros() as usize; // >= 4
    let sub = ((v >> (oct - 2)) & 0b11) as usize;
    (EXACT as usize + (oct - 4) * 4 + sub).min(BUCKETS - 1)
}

/// The smallest value that falls in bucket `i`. Percentiles interpolate
/// between this and the next bucket's lower bound.
fn bucket_lo(i: usize) -> f64 {
    if i < EXACT as usize {
        return i as f64;
    }
    let k = i - EXACT as usize;
    let oct = 4 + k / 4;
    let sub = (k % 4) as u64;
    (((4 + sub) as u64) << (oct - 2)) as f64
}

/// One measured quantity.
pub struct Hist {
    pub name: &'static str,
    pub unit: &'static str,
    buckets: Vec<AtomicU64>,
    count: AtomicU64,
    sum: AtomicU64,
    max: AtomicU64,
}

impl Hist {
    pub fn new(name: &'static str, unit: &'static str) -> Self {
        Self {
            name,
            unit,
            buckets: (0..BUCKETS).map(|_| AtomicU64::new(0)).collect(),
            count: AtomicU64::new(0),
            sum: AtomicU64::new(0),
            max: AtomicU64::new(0),
        }
    }

    /// Record one observation, in microseconds.
    ///
    /// Relaxed ordering throughout: these counters are read by a human
    /// looking at a dashboard, not by code making a decision, and the
    /// alternative costs a fence on the tick path to make a number on a
    /// screen 200µs fresher.
    pub fn record(&self, us: u64) {
        self.buckets[bucket_of(us)].fetch_add(1, Ordering::Relaxed);
        self.count.fetch_add(1, Ordering::Relaxed);
        self.sum.fetch_add(us, Ordering::Relaxed);
        self.max.fetch_max(us, Ordering::Relaxed);
    }

    pub fn record_since(&self, t: Instant) {
        self.record(t.elapsed().as_micros() as u64);
    }

    pub fn count(&self) -> u64 {
        self.count.load(Ordering::Relaxed)
    }

    /// Percentiles, in the unit recorded.
    pub fn percentile(&self, q: f64) -> f64 {
        let total = self.count();
        if total == 0 {
            return 0.0;
        }
        let want = (total as f64 * q).ceil().max(1.0) as u64;
        let mut seen = 0u64;
        for i in 0..BUCKETS {
            seen += self.buckets[i].load(Ordering::Relaxed);
            if seen >= want {
                let lo = bucket_lo(i);
                let hi = bucket_lo(i + 1).max(lo + 1.0);
                // Midpoint of the bucket: with four buckets an octave the
                // worst case is about 12% out, and claiming more precision
                // than the instrument has would be the wrong kind of lie
                // on a slide about latency.
                return (lo + hi) / 2.0;
            }
        }
        self.max.load(Ordering::Relaxed) as f64
    }

    pub fn mean(&self) -> f64 {
        let c = self.count();
        if c == 0 {
            0.0
        } else {
            self.sum.load(Ordering::Relaxed) as f64 / c as f64
        }
    }

    pub fn max(&self) -> u64 {
        self.max.load(Ordering::Relaxed)
    }

    pub fn reset(&self) {
        for b in &self.buckets {
            b.store(0, Ordering::Relaxed);
        }
        self.count.store(0, Ordering::Relaxed);
        self.sum.store(0, Ordering::Relaxed);
        self.max.store(0, Ordering::Relaxed);
    }

    pub fn snapshot(&self) -> serde_json::Value {
        serde_json::json!({
            "name": self.name,
            "unit": self.unit,
            "n": self.count(),
            "mean": round3(self.mean()),
            "p50": round3(self.percentile(0.50)),
            "p90": round3(self.percentile(0.90)),
            "p99": round3(self.percentile(0.99)),
            "max": self.max(),
        })
    }
}

fn round3(v: f64) -> f64 {
    (v * 1000.0).round() / 1000.0
}

/// Everything worth timing, in one place so the dashboard can iterate it.
pub struct Metrics {
    /// Feed tick to the frame being handed to the broadcast channel. This
    /// is the number the whole architecture exists to keep small.
    pub tick_to_wire: Hist,
    /// One aggregator pass: seven ring buffers updated from one tick.
    pub aggregate: Hist,
    /// Whole HTTP requests, excluding static files.
    pub http: Hist,
    /// One forecast: 4,000 paths, quantiles, density grid.
    pub forecast: Hist,
    /// Computing market state: indicators, levels, narrative.
    pub state: Hist,
    /// A chat turn end to end, parser or model.
    pub chat: Hist,

    pub ticks: AtomicU64,
    pub bars_closed: AtomicU64,
    pub ws_frames: AtomicU64,
    /// Times a client fell behind far enough that the broadcast channel
    /// dropped frames and we had to re-send a snapshot. Should be zero.
    pub resyncs: AtomicU64,
    pub ws_bytes: AtomicU64,
    pub http_requests: AtomicU64,
    pub chat_parser: AtomicU64,
    pub chat_model: AtomicU64,
    started: Instant,
}

impl Default for Metrics {
    fn default() -> Self {
        Self::new()
    }
}

impl Metrics {
    pub fn new() -> Self {
        Self {
            tick_to_wire: Hist::new("tick_to_wire", "us"),
            aggregate: Hist::new("aggregate", "us"),
            http: Hist::new("http", "us"),
            forecast: Hist::new("forecast", "us"),
            state: Hist::new("state", "us"),
            chat: Hist::new("chat", "us"),
            ticks: AtomicU64::new(0),
            bars_closed: AtomicU64::new(0),
            ws_frames: AtomicU64::new(0),
            resyncs: AtomicU64::new(0),
            ws_bytes: AtomicU64::new(0),
            http_requests: AtomicU64::new(0),
            chat_parser: AtomicU64::new(0),
            chat_model: AtomicU64::new(0),
            started: Instant::now(),
        }
    }

    /// Clear every counter.
    ///
    /// Cumulative-since-boot is the wrong window for a demo: the first
    /// seconds of a process include history backfill and calibration
    /// seeding, and those outliers sit in p99 forever. Being able to zero
    /// the numbers and then run a load test in front of someone is the
    /// difference between a measurement and an anecdote.
    pub fn reset(&self) {
        for h in [
            &self.tick_to_wire,
            &self.aggregate,
            &self.http,
            &self.forecast,
            &self.state,
            &self.chat,
        ] {
            h.reset();
        }
        for c in [
            &self.ticks,
            &self.bars_closed,
            &self.ws_frames,
            &self.resyncs,
            &self.ws_bytes,
            &self.http_requests,
            &self.chat_parser,
            &self.chat_model,
        ] {
            c.store(0, Ordering::Relaxed);
        }
    }

    pub fn uptime_s(&self) -> f64 {
        self.started.elapsed().as_secs_f64()
    }

    pub fn snapshot(&self) -> serde_json::Value {
        let up = self.uptime_s().max(0.001);
        let ticks = self.ticks.load(Ordering::Relaxed);
        serde_json::json!({
            "uptime_s": round3(up),
            "latency": [
                self.tick_to_wire.snapshot(),
                self.aggregate.snapshot(),
                self.http.snapshot(),
                self.state.snapshot(),
                self.forecast.snapshot(),
                self.chat.snapshot(),
            ],
            "counters": {
                "ticks": ticks,
                "ticks_per_sec": round3(ticks as f64 / up),
                "bars_closed": self.bars_closed.load(Ordering::Relaxed),
                "ws_frames": self.ws_frames.load(Ordering::Relaxed),
                "resyncs": self.resyncs.load(Ordering::Relaxed),
                "ws_mib": round3(self.ws_bytes.load(Ordering::Relaxed) as f64 / 1_048_576.0),
                "http_requests": self.http_requests.load(Ordering::Relaxed),
                "chat_parser": self.chat_parser.load(Ordering::Relaxed),
                "chat_model": self.chat_model.load(Ordering::Relaxed),
            },
            "note": "Latencies are in microseconds, measured in this process since it started. \
Buckets are four per octave, so percentiles are accurate to about 12%.",
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn small_values_are_exact() {
        let h = Hist::new("t", "us");
        for v in 0..16u64 {
            assert_eq!(bucket_of(v), v as usize, "value {v}");
        }
        h.record(3);
        assert_eq!(h.count(), 1);
        assert_eq!(h.max(), 3);
    }

    #[test]
    fn buckets_are_monotonic_and_contain_their_values() {
        let mut last = 0usize;
        for v in [16u64, 17, 23, 31, 32, 100, 999, 1_000, 65_536, 1_000_000, 60_000_000] {
            let b = bucket_of(v);
            assert!(b >= last, "bucket for {v} went backwards");
            last = b;
            let lo = bucket_lo(b);
            let hi = bucket_lo(b + 1);
            assert!(
                lo <= v as f64 && (v as f64) < hi,
                "{v} not inside bucket {b} [{lo}, {hi})"
            );
        }
    }

    /// The claim made on the dashboard — percentiles good to ~12% — has to
    /// be true, so it is a test rather than a comment.
    #[test]
    fn percentiles_are_within_the_promised_error() {
        let h = Hist::new("t", "us");
        // A spread that covers the range we actually see: tens of
        // microseconds to tens of milliseconds.
        for i in 1..=10_000u64 {
            h.record(i * 7);
        }
        for (q, truth) in [(0.5, 35_000.0), (0.9, 63_000.0), (0.99, 69_300.0)] {
            let got = h.percentile(q);
            let err = (got - truth).abs() / truth;
            assert!(err < 0.12, "p{q}: got {got}, expected ~{truth}, off by {err:.3}");
        }
        assert_eq!(h.max(), 70_000);
    }

    #[test]
    fn an_empty_histogram_reports_zero_rather_than_panicking() {
        let h = Hist::new("t", "us");
        assert_eq!(h.percentile(0.5), 0.0);
        assert_eq!(h.mean(), 0.0);
        assert_eq!(h.max(), 0);
        let _ = h.snapshot();
    }

    #[test]
    fn extreme_values_saturate_instead_of_panicking() {
        let h = Hist::new("t", "us");
        h.record(u64::MAX);
        h.record(0);
        assert_eq!(h.count(), 2);
        // Still answers, still ordered.
        assert!(h.percentile(0.99) >= h.percentile(0.5));
    }
}
