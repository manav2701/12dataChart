use crate::model::Tick;
use tokio::sync::mpsc;

/// Every feed looks the same to the engine. Swapping the live feed for replay
/// or synthetic is one line in main.rs -- which is the point, because the real
/// feed spec lands at 12:12 and the engine must not care.
pub enum Source {
    Synthetic(super::synthetic::Synthetic),
    TwelveData(super::twelvedata_ws::TwelveData),
}

impl Source {
    pub async fn run(self, out: mpsc::Sender<Tick>) -> anyhow::Result<()> {
        match self {
            Source::Synthetic(s) => s.run(out).await,
            Source::TwelveData(s) => s.run(out).await,
        }
    }
}
