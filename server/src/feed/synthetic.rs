use crate::model::Tick;
use rand::rngs::SmallRng;
use rand::{Rng, SeedableRng};
use tokio::sync::mpsc;
use tokio::time::{interval, Duration};

/// A believable random walk, so the renderer can be built and demoed with the
/// upstream feed down, rate-limited, or simply closed for the weekend.
pub struct Synthetic {
    pub symbols: Vec<String>,
    pub seeds: Vec<f64>,
    pub ticks_per_sec: u32,
}

impl Synthetic {
    pub fn new(symbols: &[String]) -> Self {
        let seeds = symbols.iter().map(|s| seed_price(s)).collect();
        Synthetic { symbols: symbols.to_vec(), seeds, ticks_per_sec: 12 }
    }

    pub async fn run(self, out: mpsc::Sender<Tick>) -> anyhow::Result<()> {
        let mut rng = SmallRng::from_entropy();
        let mut px = self.seeds.clone();
        let mut dayvol = vec![0.0f64; self.symbols.len()];
        let period = Duration::from_millis((1000 / self.ticks_per_sec.max(1)) as u64);
        let mut iv = interval(period);
        iv.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);

        tracing::info!(symbols = self.symbols.len(), "synthetic feed running");

        loop {
            iv.tick().await;
            let sym = rng.gen_range(0..self.symbols.len());
            // ~0.04% per-tick sigma, with occasional bursts so volatility clusters.
            let burst: f64 = if rng.gen_bool(0.01) { 6.0 } else { 1.0 };
            let drift: f64 = rng.gen_range(-1.0f64..1.0f64) * 0.0004 * burst;
            let factor: f64 = (1.0f64 + drift).max(0.5f64);
            px[sym] *= factor;
            dayvol[sym] += rng.gen_range(0.1..4.0);

            let t = Tick {
                sym: sym as u16,
                ts: now_ms(),
                price: round_to(px[sym]),
                day_volume: Some(dayvol[sym]),
            };
            if out.send(t).await.is_err() {
                return Ok(());
            }
        }
    }
}

pub fn seed_price(sym: &str) -> f64 {
    match sym.split('/').next().unwrap_or("") {
        "BTC" => 101_400.0,
        "ETH" => 3_640.0,
        "SOL" => 214.0,
        "XRP" => 2.41,
        "DOGE" => 0.38,
        _ => 100.0,
    }
}

fn round_to(p: f64) -> f64 {
    if p >= 1000.0 { (p * 100.0).round() / 100.0 }
    else if p >= 1.0 { (p * 10_000.0).round() / 10_000.0 }
    else { (p * 1_000_000.0).round() / 1_000_000.0 }
}

pub fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_millis() as i64
}
