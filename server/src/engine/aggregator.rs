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
                Some(_) => { /* out-of-order tick, older than the current bar: drop */ }
                None => {
                    let fresh = Bar::open(slot, t.price, dv);
                    ring.push(fresh);
                    out.push(Ev::BarUpd { sym: t.sym, tf, bar: fresh });
                }
            }
        }
    }
}
