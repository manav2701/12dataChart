use crate::model::{Bar, Tf, Tick};
use super::ring::Ring;

/// What one tick produced. Consumed by the broadcaster.
#[derive(Clone, Copy, Debug)]
pub enum Ev {
    Tick { sym: u16, ts: i64, price: f64 },
    BarUpd { sym: u16, tf: Tf, bar: Bar },
    BarClose { sym: u16, tf: Tf, bar: Bar },
}

/// Per-symbol multi-timeframe aggregation state.
pub struct Aggregator {
    pub rings: [Ring; 7],
    pub last_price: f64,
    pub last_ts: i64,
    last_day_volume: Option<f64>,
    /// Ticks that arrived after their bar had moved on and were applied
    /// to it retrospectively.
    pub late: u64,
    /// Ticks older than anything still in the ring. Nothing to correct.
    pub dropped: u64,
}

impl Aggregator {
    pub fn new() -> Self {
        Aggregator {
            rings: [
                Ring::new(Tf::S1.capacity()),
                Ring::new(Tf::S5.capacity()),
                Ring::new(Tf::M1.capacity()),
                Ring::new(Tf::M5.capacity()),
                Ring::new(Tf::M15.capacity()),
                Ring::new(Tf::H1.capacity()),
                Ring::new(Tf::D1.capacity()),
            ],
            last_price: 0.0,
            last_ts: 0,
            last_day_volume: None,
            late: 0,
            dropped: 0,
        }
    }

    #[inline]
    pub fn ring(&self, tf: Tf) -> &Ring { &self.rings[tf.idx()] }

    /// Feed one tick through every timeframe.
    ///
    /// `out` is drained by the caller; it is reused across calls so this path
    /// allocates nothing.
    pub fn on_tick(&mut self, t: &Tick, out: &mut Vec<Ev>) {
        // Upstream reports day_volume CUMULATIVE for the session. Per-bar volume
        // is the delta. A decrease means the session rolled over, so treat the
        // new value as the fresh baseline rather than emitting a negative.
        let dv = match (self.last_day_volume, t.day_volume) {
            (Some(prev), Some(now)) if now >= prev => now - prev,
            (_, Some(_)) => 0.0,
            (_, None) => 0.0,
        };
        if t.day_volume.is_some() {
            self.last_day_volume = t.day_volume;
        }

        self.last_price = t.price;
        self.last_ts = t.ts;
        out.push(Ev::Tick { sym: t.sym, ts: t.ts, price: t.price });

        // Counted per tick, not per ring: one late print is one late
        // print, however many timeframes it touches.
        let mut corrected = false;
        let mut missing = false;

        for tf in Tf::ALL {
            let slot = t.ts - t.ts.rem_euclid(tf.ms());
            let ring = &mut self.rings[tf.idx()];

            match ring.last().map(|b| b.t) {
                Some(cur) if cur == slot => {
                    let b = ring.last_mut().unwrap();
                    b.apply(t.price, dv);
                    let bar = *b;
                    out.push(Ev::BarUpd { sym: t.sym, tf, bar });
                }
                Some(cur) if slot > cur => {
                    let closed = *ring.last().unwrap();
                    out.push(Ev::BarClose { sym: t.sym, tf, bar: closed });

                    // Fill quiet periods with flat bars so the x-axis has no holes.
                    // Bounded so a long gap (a weekend) cannot stall the tick path.
                    let mut gap = cur + tf.ms();
                    let mut filled = 0;
                    while gap < slot && filled < 512 {
                        ring.push(Bar::flat(gap, closed.c));
                        gap += tf.ms();
                        filled += 1;
                    }

                    let fresh = Bar::open(slot, t.price, dv);
                    ring.push(fresh);
                    out.push(Ev::BarUpd { sym: t.sym, tf, bar: fresh });
                }
                Some(_) => {
                    // A tick older than the bar we are building. It used
                    // to be dropped here, which meant a late print simply
                    // never reached the chart and our high or low quietly
                    // disagreed with the venue for the rest of the
                    // session. Apply it to the bar it belongs to and tell
                    // everyone watching, so their copy is corrected too.
                    if let Some(b) = ring.at_mut(slot) {
                        b.apply_late(t.price, dv);
                        let bar = *b;
                        out.push(Ev::BarUpd { sym: t.sym, tf, bar });
                        corrected = true;
                    } else {
                        // Older than anything we still hold on THIS
                        // timeframe. The minute ring may still have it
                        // even when the one-second ring has rolled past,
                        // so this is only a loss if every ring says so.
                        missing = true;
                    }
                }
                None => {
                    let fresh = Bar::open(slot, t.price, dv);
                    ring.push(fresh);
                    out.push(Ev::BarUpd { sym: t.sym, tf, bar: fresh });
                }
            }
        }

        if corrected { self.late += 1; }
        else if missing { self.dropped += 1; }
    }
}

#[cfg(test)]
mod late_tick_tests {
    use super::*;
    use crate::model::Tick;

    fn tick(ts: i64, price: f64) -> Tick {
        Tick { sym: 0, ts, price, day_volume: None }
    }

    /// The failure this was written for: a print that reaches us after
    /// its minute has closed used to vanish, and the bar's high stayed
    /// wrong for the rest of the session.
    #[test]
    fn a_late_tick_corrects_the_bar_it_belongs_to() {
        let mut a = Aggregator::new();
        let mut out = Vec::new();
        a.on_tick(&tick(60_000, 100.0), &mut out);
        a.on_tick(&tick(120_000, 101.0), &mut out); // next minute: the first closes

        out.clear();
        a.on_tick(&tick(90_000, 180.0), &mut out); // belongs to the FIRST minute

        let m1 = &a.rings[Tf::M1.idx()];
        let first = m1.tail(2)[0];
        assert_eq!(first.t, 60_000);
        assert_eq!(first.h, 180.0, "the late print should have raised the high");
        assert_eq!(a.late, 1);
        assert!(
            out.iter().any(|e| matches!(e, Ev::BarUpd { bar, .. } if bar.t == 60_000)),
            "watchers must be told, or only the server is correct",
        );
    }

    /// A late tick is not the last trade of its slot, whatever order it
    /// reached us in, so it must not rewrite the close.
    #[test]
    fn a_late_tick_does_not_rewrite_the_close() {
        let mut a = Aggregator::new();
        let mut out = Vec::new();
        a.on_tick(&tick(60_000, 100.0), &mut out);
        a.on_tick(&tick(90_000, 105.0), &mut out);
        a.on_tick(&tick(120_000, 101.0), &mut out);

        a.on_tick(&tick(70_000, 180.0), &mut out);
        let first = a.rings[Tf::M1.idx()].tail(2)[0];
        assert_eq!(first.c, 105.0, "close belongs to the last trade by time");
        assert_eq!(first.h, 180.0);
    }

    /// Applying the same correction twice must not move the bar twice.
    #[test]
    fn corrections_are_idempotent_on_the_range() {
        let mut a = Aggregator::new();
        let mut out = Vec::new();
        a.on_tick(&tick(60_000, 100.0), &mut out);
        a.on_tick(&tick(120_000, 101.0), &mut out);

        a.on_tick(&tick(90_000, 180.0), &mut out);
        let once = a.rings[Tf::M1.idx()].tail(2)[0];
        a.on_tick(&tick(90_000, 180.0), &mut out);
        let twice = a.rings[Tf::M1.idx()].tail(2)[0];
        assert_eq!(once.h, twice.h);
        assert_eq!(once.l, twice.l);
    }

    /// Older than the whole ring: there is no bar to fix. It is counted
    /// rather than silently discarded.
    #[test]
    fn a_tick_older_than_everything_is_counted_not_hidden() {
        let mut a = Aggregator::new();
        let mut out = Vec::new();
        a.on_tick(&tick(600_000, 100.0), &mut out);
        a.on_tick(&tick(660_000, 101.0), &mut out);

        a.on_tick(&tick(60_000, 99.0), &mut out);
        assert_eq!(a.dropped, 1);
        assert_eq!(a.late, 0);
    }
}
