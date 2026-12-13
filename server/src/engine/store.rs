use crate::model::{Bar, Tf, Tick};
use super::aggregator::{Aggregator, Ev};
use super::annotations::{AnnoStore, Annotation, Annotations, NewAnnotation};
use super::horizon::Params;
use super::view::ViewCmd;
use super::horizon_store::HorizonSlot;
use super::metrics::Metrics;
use super::state::MarketState;
use bytes::Bytes;
use parking_lot::RwLock;
use std::collections::HashMap;
use std::sync::Arc;
use tokio::sync::broadcast;

/// One already-serialised event, addressed. Keeping the body as a String and
/// the routing keys as integers means a subscriber filters on two integer
/// comparisons instead of parsing JSON it is about to discard, and the body is
/// serialised once for every reader rather than once per reader.
pub struct JsonEv {
    pub sym: u16,
    /// `None` means "not tied to a timeframe", which is how annotations and
    /// service events reach every subscriber whatever interval they chose.
    pub tf: Option<u8>,
    pub kind: &'static str,
    pub body: String,
}

pub struct SymbolStore {
    pub id: u16,
    pub name: String,
    pub agg: Aggregator,
}

/// The single source of truth. One process owns it; everything reads through it.
pub struct Hub {
    /// Deliberate damage to the wire, off unless asked for, and
    /// self-expiring when it is.
    pub chaos: crate::engine::chaos::Chaos,
    /// Latency and throughput, measured in this process. Lives on the Hub
    /// because every path that is worth timing already has one.
    pub metrics: Metrics,
    pub stores: Vec<RwLock<SymbolStore>>,
    pub index: HashMap<String, u16>,
    pub names: Vec<String>,
    /// Binary frames for browser clients.
    pub tx: broadcast::Sender<Arc<Bytes>>,
    /// JSON frames for agent clients and for annotation fan-out.
    pub tx_json: broadcast::Sender<Arc<JsonEv>>,
    /// Agent-written annotations, bounded per symbol.
    pub anno: AnnoStore,
    /// One cached forward ensemble and calibration record per symbol.
    pub horizon: Vec<HorizonSlot>,
    /// Watch conditions and what to do when they hold.
    pub autos: crate::engine::automation::AutomationStore,
    /// One counter per channel, where a channel is one (symbol, timeframe)
    /// pair -- plus one per symbol for the tick stream, which carries no
    /// timeframe. See `Seqs`.
    seqs: Seqs,
}

/// A sequence number is only worth the four bytes it costs if a gap in it
/// means something. A single global counter does not: a browser watching
/// BTC on the minute filters away almost every frame the server sends, so
/// it sees 7, 23, 41, 88 and cannot tell the frames it discarded from the
/// frames it never received. That is a sequence number you pay for and
/// cannot use.
///
/// So the counter is per channel, and a channel is exactly what a client
/// subscribes to. Then consecutive means consecutive, and any jump is a
/// real loss the client can act on -- which is what the recovery path in
/// `ws_human` relies on.
pub struct Seqs {
    /// `[symbol][timeframe]`.
    bars: Vec<[std::sync::atomic::AtomicU32; Tf::ALL.len()]>,
    /// Ticks carry no timeframe, so they are their own channel per symbol.
    ticks: Vec<std::sync::atomic::AtomicU32>,
}

impl Seqs {
    fn new(n: usize) -> Self {
        Seqs {
            bars: (0..n).map(|_| std::array::from_fn(|_| std::sync::atomic::AtomicU32::new(0))).collect(),
            ticks: (0..n).map(|_| std::sync::atomic::AtomicU32::new(0)).collect(),
        }
    }
}

impl Hub {
    pub fn new(symbols: &[String]) -> Arc<Self> {
        let mut stores = Vec::with_capacity(symbols.len());
        let mut index = HashMap::new();
        for (i, name) in symbols.iter().enumerate() {
            index.insert(name.clone(), i as u16);
            stores.push(RwLock::new(SymbolStore {
                id: i as u16,
                name: name.clone(),
                agg: Aggregator::new(),
            }));
        }
        let (tx, _) = broadcast::channel(4096);
        let (tx_json, _) = broadcast::channel(1024);
        Arc::new(Hub {
            chaos: crate::engine::chaos::Chaos::default(),
            metrics: Metrics::new(),
            anno: AnnoStore::new(Annotations::new(symbols.len())),
            autos: crate::engine::automation::AutomationStore::new(),
            horizon: (0..symbols.len()).map(|_| HorizonSlot::default()).collect(),
            stores,
            index,
            names: symbols.to_vec(),
            tx,
            tx_json,
            seqs: Seqs::new(symbols.len()),
        })
    }

    pub fn id_of(&self, name: &str) -> Option<u16> {
        self.index.get(name).copied()
    }

    /// The next sequence number on one symbol's bar channel for `tf`.
    /// First frame on a channel is 1, so 0 can mean "nothing sent yet".
    pub fn next_bar_seq(&self, sym: u16, tf: Tf) -> u32 {
        self.seqs.bars[sym as usize][tf.idx()]
            .fetch_add(1, std::sync::atomic::Ordering::Relaxed)
            + 1
    }

    /// The next sequence number on one symbol's tick channel.
    pub fn next_tick_seq(&self, sym: u16) -> u32 {
        self.seqs.ticks[sym as usize].fetch_add(1, std::sync::atomic::Ordering::Relaxed) + 1
    }

    /// What the last frame sent on a bar channel was numbered, without
    /// consuming one. A snapshot carries this so the client knows the
    /// number it should see next.
    pub fn bar_seq_now(&self, sym: u16, tf: Tf) -> u32 {
        self.seqs.bars[sym as usize][tf.idx()].load(std::sync::atomic::Ordering::Relaxed)
    }

    /// Late prints corrected, and prints too old to correct, summed
    /// across every symbol. Integrity numbers belong on the page, not
    /// only in a log nobody reads during a demo.
    pub fn correction_counts(&self) -> (u64, u64) {
        let mut late = 0;
        let mut dropped = 0;
        for st in &self.stores {
            let g = st.read();
            late += g.agg.late;
            dropped += g.agg.dropped;
        }
        (late, dropped)
    }

    /// Bulk-load history for one symbol/timeframe at boot.
    pub fn load_history(&self, sym: u16, tf: Tf, bars: &[Bar]) {
        let mut s = self.stores[sym as usize].write();
        s.agg.rings[tf.idx()].load(bars);
        if let Some(last) = bars.last() {
            s.agg.last_price = last.c;
            s.agg.last_ts = last.t;
        }
    }

    pub fn tail(&self, sym: u16, tf: Tf, n: usize) -> Vec<Bar> {
        self.stores[sym as usize].read().agg.ring(tf).tail(n)
    }

    /// Page back: the `n` bars before `t`. Empty when we hold nothing older,
    /// which is how the chart learns to stop asking.
    pub fn before(&self, sym: u16, tf: Tf, t: i64, n: usize) -> Vec<Bar> {
        self.stores[sym as usize].read().agg.ring(tf).before(t, n)
    }

    pub fn last_price(&self, sym: u16) -> f64 {
        self.stores[sym as usize].read().agg.last_price
    }

    /// Run one tick through the aggregator. `scratch` is reused by the caller.
    pub fn ingest(&self, t: &Tick, scratch: &mut Vec<Ev>) {
        scratch.clear();
        let mut s = self.stores[t.sym as usize].write();
        s.agg.on_tick(t, scratch);
    }

    pub fn name_of(&self, sym: u16) -> &str {
        &self.names[sym as usize]
    }

    /// Everything an agent needs about one symbol, derived from the same bars
    /// the chart draws. `None` when there is not enough history yet to say
    /// anything honest.
    pub fn state(&self, sym: u16, tf: Tf, lookback: usize) -> Option<MarketState> {
        let t0 = std::time::Instant::now();
        let bars = self.tail(sym, tf, lookback);
        let out = MarketState::compute(self.name_of(sym), tf, &bars);
        self.metrics.state.record_since(t0);
        out
    }

    /// Store an annotation and fan it out to every connected client.
    pub fn annotate(&self, sym: u16, n: NewAnnotation) -> Result<Annotation, &'static str> {
        let a = self.anno.write().add(sym, n, now_ms())?;
        if let Ok(body) = serde_json::to_string(&a) {
            let _ = self.tx_json.send(Arc::new(JsonEv {
                sym,
                tf: None,
                kind: "annotation",
                body,
            }));
        }
        Ok(a)
    }

    /// Broadcast a view command to every browser watching this symbol.
    ///
    /// The Hub stores nothing: a view is whatever each client is currently
    /// showing, and two people looking at the same symbol are allowed to
    /// disagree about it. The command is an event, not state — which also
    /// means a client that connects later is not retroactively yanked to
    /// someone else's zoom level.
    pub fn push_view(&self, sym: u16, cmd: &ViewCmd) -> Result<(), &'static str> {
        if cmd.is_empty() {
            return Err("that command would not change anything");
        }
        let body = serde_json::to_string(cmd).map_err(|_| "could not encode the command")?;
        let _ = self.tx_json.send(Arc::new(JsonEv {
            sym,
            tf: None,
            kind: "view",
            body,
        }));
        Ok(())
    }

    pub fn annotations(&self, sym: u16) -> Vec<Annotation> {
        self.anno.read().list(sym)
    }

    /// A stable per-symbol seed, so the same bar always yields the same
    /// cloud and two readers of the same instant agree.
    pub fn horizon_seed(&self, sym: u16) -> u64 {
        0x9E37_79B9_7F4A_7C15u64.wrapping_mul(sym as u64 + 1)
    }

    /// Score any forecast that this bar close has made due.
    pub fn settle_horizon(&self, sym: u16, tf: Tf, bar: &Bar) -> usize {
        self.horizon[sym as usize].settle(tf, bar)
    }

    /// Seed the calibration record by walking history. Runs once at boot,
    /// off the request path.
    pub fn seed_calibration(&self, sym: u16, tf: Tf, params: Params, anchors: usize) -> usize {
        // Enough history for every anchor to sit a full horizon from the
        // next, so the scored outcomes are close to independent.
        let want = params.lookback + params.steps * (anchors + 2) + 64;
        let bars = self.tail(sym, tf, want);
        self.horizon[sym as usize].backfill(&bars, tf, params, self.horizon_seed(sym), anchors)
    }
}

pub fn now_ms() -> i64 {
    use std::time::{SystemTime, UNIX_EPOCH};
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0)
}
#[cfg(test)]
mod seq_tests {
    use super::*;

    fn hub() -> Arc<Hub> {
        Hub::new(&["BTC/USD".to_string(), "ETH/USD".to_string()])
    }

    #[test]
    fn a_channel_counts_from_one_and_never_skips() {
        let h = hub();
        for expected in 1..=5 {
            assert_eq!(h.next_bar_seq(0, Tf::M1), expected);
        }
    }

    #[test]
    fn channels_do_not_borrow_each_others_numbers() {
        let h = hub();
        // Traffic on every other channel, which under one global counter
        // would have pushed BTC/1min's next number into the hundreds.
        for _ in 0..100 {
            h.next_bar_seq(0, Tf::S1);
            h.next_bar_seq(1, Tf::M1);
            h.next_tick_seq(0);
        }
        // The client watching BTC on the minute still sees its first frame.
        assert_eq!(h.next_bar_seq(0, Tf::M1), 1);
    }

    #[test]
    fn a_snapshot_tells_the_client_what_to_expect_next() {
        let h = hub();
        for _ in 0..7 {
            h.next_bar_seq(0, Tf::M1);
        }
        // Reading does not consume: the snapshot says "you have up to 7",
        // and the next live frame is 8.
        assert_eq!(h.bar_seq_now(0, Tf::M1), 7);
        assert_eq!(h.bar_seq_now(0, Tf::M1), 7);
        assert_eq!(h.next_bar_seq(0, Tf::M1), 8);
    }

    #[test]
    fn ticks_are_their_own_channel_not_the_one_second_bars() {
        let h = hub();
        // Ticks go out with tf=0 in the header, which is also S1's code.
        // If they shared a counter, a client watching 1s bars would see
        // gaps every time a tick went past.
        h.next_tick_seq(0);
        h.next_tick_seq(0);
        assert_eq!(h.next_bar_seq(0, Tf::S1), 1);
    }
}
