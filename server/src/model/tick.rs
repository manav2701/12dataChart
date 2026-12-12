/// A normalised trade/price tick, whatever the upstream source.
#[derive(Clone, Copy, Debug)]
pub struct Tick {
    pub sym: u16,
    /// unix milliseconds
    pub ts: i64,
    pub price: f64,
    /// Cumulative day volume as reported upstream, if present.
    pub day_volume: Option<f64>,
}
