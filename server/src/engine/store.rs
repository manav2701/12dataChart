use crate::model::{Bar, Tf, Tick};
use super::aggregator::{Aggregator, Ev};
use bytes::Bytes;
use parking_lot::RwLock;
use std::collections::HashMap;
use std::sync::Arc;
use tokio::sync::broadcast;

pub struct SymbolStore {
    pub id: u16,
    pub name: String,
    pub agg: Aggregator,
}

/// The single source of truth. One process owns it; everything reads through it.
pub struct Hub {
    pub stores: Vec<RwLock<SymbolStore>>,
    pub index: HashMap<String, u16>,
    pub names: Vec<String>,
    /// Binary frames for browser clients.
    pub tx: broadcast::Sender<Arc<Bytes>>,
    /// JSON frames for agent clients.
    pub tx_json: broadcast::Sender<Arc<String>>,
    seq: std::sync::atomic::AtomicU32,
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
            stores,
            index,
            names: symbols.to_vec(),
            tx,
            tx_json,
            seq: std::sync::atomic::AtomicU32::new(0),
        })
    }

    pub fn id_of(&self, name: &str) -> Option<u16> {
        self.index.get(name).copied()
    }

    pub fn next_seq(&self) -> u32 {
        self.seq.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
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

    pub fn last_price(&self, sym: u16) -> f64 {
        self.stores[sym as usize].read().agg.last_price
    }

    /// Run one tick through the aggregator. `scratch` is reused by the caller.
    pub fn ingest(&self, t: &Tick, scratch: &mut Vec<Ev>) {
        scratch.clear();
        let mut s = self.stores[t.sym as usize].write();
        s.agg.on_tick(t, scratch);
    }
}
