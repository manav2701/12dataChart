use serde::Serialize;

/// One OHLCV bar. `#[repr(C)]` with 6 x 8-byte fields: exactly 48 bytes, no padding.
#[repr(C)]
#[derive(Clone, Copy, Debug, Serialize)]
pub struct Bar {
    /// Bar-open time, unix milliseconds.
    pub t: i64,
    pub o: f64,
    pub h: f64,
    pub l: f64,
    pub c: f64,
    /// Per-bar volume (already a delta, never cumulative).
    pub v: f64,
}

pub const BAR_BYTES: usize = 48;

impl Bar {
    pub fn open(t: i64, price: f64, vol: f64) -> Self {
        Bar { t, o: price, h: price, l: price, c: price, v: vol }
    }

    /// Flat continuation bar for a period with no trades.
    pub fn flat(t: i64, price: f64) -> Self {
        Bar { t, o: price, h: price, l: price, c: price, v: 0.0 }
    }

    #[inline]
    pub fn apply(&mut self, price: f64, vol: f64) {
        if price > self.h { self.h = price; }
        if price < self.l { self.l = price; }
        self.c = price;
        self.v += vol;
    }

    /// A tick that arrived after its bar had moved on.
    ///
    /// It extends the range and adds its volume, but it does NOT touch
    /// the close. The close is the last trade in the slot *by time*, and
    /// a tick that reaches us late is by definition not that trade --
    /// letting it set the close would rewrite a settled bar to whichever
    /// straggler happened to arrive last, which is worse than the small
    /// error of leaving it.
    ///
    /// The open is likewise left alone: we cannot know whether this tick
    /// preceded the one that opened the bar, and guessing would make the
    /// correction non-deterministic on replay.
    pub fn apply_late(&mut self, price: f64, vol: f64) {
        if price > self.h { self.h = price; }
        if price < self.l { self.l = price; }
        self.v += vol;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn bar_is_48_bytes() {
        assert_eq!(std::mem::size_of::<Bar>(), BAR_BYTES);
    }
}
