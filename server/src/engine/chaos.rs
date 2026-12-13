//! Deliberate damage to the wire, so that recovery can be shown rather
//! than claimed.
//!
//! The loudest complaint about every charting product we read -- 143
//! points on the most-upvoted thread, and the same story in a dozen
//! others -- is not that charts are slow on a quiet afternoon. It is
//! that they come apart at the open: the feed hiccups, bars go missing,
//! and the chart keeps drawing as though nothing happened. Every vendor
//! says their reconnect logic is solid. None of them lets you watch it
//! fail.
//!
//! So this breaks our own feed on request.
//!
//! The single most important property: **chaos is applied at the socket,
//! never to the store.** Ticks reach the aggregator untouched and the
//! rings stay correct. What gets dropped, duplicated, delayed or
//! reordered is the copy on its way to one browser. That is what makes
//! the demonstration honest -- when the client notices a gap and asks
//! again, the server genuinely has the right answer to give it, which is
//! precisely the situation a real outage produces. Corrupting the store
//! instead would prove nothing except that we can write bad data.
//!
//! Every setting expires on its own. A switch you can leave on by
//! accident is a switch that ends up on during the demo.

use std::sync::atomic::{AtomicBool, AtomicI64, AtomicU32, AtomicU64, Ordering::Relaxed};

/// How long a chaos setting lives if the caller does not say.
pub const DEFAULT_WINDOW_MS: i64 = 30_000;

#[derive(Default)]
pub struct Chaos {
    /// Percent of frames to discard on their way out. The client's own
    /// sequence check is what should notice.
    pub drop_pct: AtomicU32,
    /// Percent of frames to send twice. Nothing should move: every
    /// update is an upsert keyed on its timestamp.
    pub dup_pct: AtomicU32,
    /// Percent of frames to hold back and release after the one behind
    /// them, which is how a late bar actually reaches a browser.
    pub reorder_pct: AtomicU32,
    /// Freeze the socket for this long. The broadcast channel laps the
    /// stalled client, and the lag path resyncs it.
    pub stall_ms: AtomicU32,
    /// Bumped to cut every open socket exactly once.
    pub disconnect_epoch: AtomicU64,
    /// Unix ms after which everything above is ignored.
    pub until_ms: AtomicI64,

    /// What it actually did, as opposed to what was asked for.
    pub dropped: AtomicU64,
    pub duplicated: AtomicU64,
    pub reordered: AtomicU64,
    pub stalled: AtomicU64,
    pub disconnected: AtomicU64,

    /// Set while a run is in progress, for the banner.
    pub armed: AtomicBool,
}

impl Chaos {
    /// Whether the window is still open. Reading this is one atomic load
    /// on the hot path, which is the budget it deserves.
    pub fn active(&self, now_ms: i64) -> bool {
        self.until_ms.load(Relaxed) > now_ms
    }

    pub fn arm(&self, drop: u32, dup: u32, reorder: u32, stall: u32, window_ms: i64, now_ms: i64) {
        self.drop_pct.store(drop.min(100), Relaxed);
        self.dup_pct.store(dup.min(100), Relaxed);
        self.reorder_pct.store(reorder.min(100), Relaxed);
        self.stall_ms.store(stall.min(10_000), Relaxed);
        self.until_ms.store(now_ms + window_ms.clamp(0, 300_000), Relaxed);
        self.armed.store(true, Relaxed);
    }

    /// End the run now. The counters stay: what happened is the point.
    pub fn calm(&self) {
        self.drop_pct.store(0, Relaxed);
        self.dup_pct.store(0, Relaxed);
        self.reorder_pct.store(0, Relaxed);
        self.stall_ms.store(0, Relaxed);
        self.until_ms.store(0, Relaxed);
        self.armed.store(false, Relaxed);
    }

    pub fn reset_counts(&self) {
        for c in [
            &self.dropped,
            &self.duplicated,
            &self.reordered,
            &self.stalled,
            &self.disconnected,
        ] {
            c.store(0, Relaxed);
        }
    }

    pub fn cut_sockets(&self) {
        self.disconnect_epoch.fetch_add(1, Relaxed);
    }

    pub fn snapshot(&self, now_ms: i64) -> serde_json::Value {
        let until = self.until_ms.load(Relaxed);
        serde_json::json!({
            "active": until > now_ms,
            "ends_in_ms": (until - now_ms).max(0),
            "settings": {
                "drop_pct": self.drop_pct.load(Relaxed),
                "dup_pct": self.dup_pct.load(Relaxed),
                "reorder_pct": self.reorder_pct.load(Relaxed),
                "stall_ms": self.stall_ms.load(Relaxed),
            },
            "did": {
                "frames_dropped": self.dropped.load(Relaxed),
                "frames_duplicated": self.duplicated.load(Relaxed),
                "frames_reordered": self.reordered.load(Relaxed),
                "sockets_stalled": self.stalled.load(Relaxed),
                "sockets_cut": self.disconnected.load(Relaxed),
            },
            "note": "Damage is applied to the socket, never to the store. \
                     The server keeps the correct bars throughout, which is \
                     what lets a client that notices a gap recover by asking \
                     again."
        })
    }
}

/// A small xorshift, seeded per connection.
///
/// `rand`'s thread RNG would do, but this runs per frame on the send
/// path and a connection-local `u64` is three instructions. Chaos does
/// not need cryptographic randomness; it needs to be cheap enough that
/// having it compiled in costs nothing when the window is shut.
pub struct Dice(u64);

impl Dice {
    pub fn seeded(seed: u64) -> Self {
        Dice(seed | 1)
    }
    fn next(&mut self) -> u64 {
        let mut x = self.0;
        x ^= x << 13;
        x ^= x >> 7;
        x ^= x << 17;
        self.0 = x;
        x
    }
    /// True with probability `pct`/100.
    pub fn hits(&mut self, pct: u32) -> bool {
        pct > 0 && (self.next() % 100) < pct as u64
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn now() -> i64 {
        1_700_000_000_000
    }

    #[test]
    fn a_window_that_has_passed_is_not_active() {
        let c = Chaos::default();
        c.arm(50, 0, 0, 0, 1_000, now());
        assert!(c.active(now()));
        assert!(c.active(now() + 999));
        assert!(!c.active(now() + 1_001), "chaos must expire on its own");
    }

    #[test]
    fn calm_ends_it_but_keeps_the_record() {
        let c = Chaos::default();
        c.arm(50, 0, 0, 0, 10_000, now());
        c.dropped.store(7, Relaxed);
        c.calm();
        assert!(!c.active(now()));
        assert_eq!(c.dropped.load(Relaxed), 7, "what happened is the point");
    }

    #[test]
    fn a_window_cannot_be_opened_for_ever() {
        let c = Chaos::default();
        c.arm(100, 0, 0, 0, 86_400_000, now());
        assert!(!c.active(now() + 300_001), "clamped to five minutes");
    }

    #[test]
    fn percentages_are_about_right_and_zero_means_never() {
        let mut d = Dice::seeded(12345);
        let mut hits = 0;
        for _ in 0..10_000 {
            if d.hits(25) {
                hits += 1;
            }
        }
        assert!((2000..3000).contains(&hits), "got {hits} of 10000 at 25%");
        assert!(!(0..1000).map(|_| d.hits(0)).any(|x| x));
    }

    #[test]
    fn a_setting_over_a_hundred_is_clamped_not_wrapped() {
        let c = Chaos::default();
        c.arm(900, 0, 0, 0, 1_000, now());
        assert_eq!(c.drop_pct.load(Relaxed), 100);
    }
}
