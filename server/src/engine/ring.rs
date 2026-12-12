use crate::model::Bar;
use std::collections::VecDeque;

/// Fixed-capacity bar buffer. Allocated once at boot; never grows afterwards,
/// so nothing on the tick path touches the allocator.
pub struct Ring {
    buf: VecDeque<Bar>,
    cap: usize,
}

impl Ring {
    pub fn new(cap: usize) -> Self {
        Ring { buf: VecDeque::with_capacity(cap), cap }
    }

    #[inline]
    pub fn push(&mut self, b: Bar) {
        if self.buf.len() == self.cap {
            self.buf.pop_front();
        }
        self.buf.push_back(b);
    }

    #[inline]
    pub fn last(&self) -> Option<&Bar> { self.buf.back() }

    #[inline]
    pub fn last_mut(&mut self) -> Option<&mut Bar> { self.buf.back_mut() }

    #[inline]
    pub fn len(&self) -> usize { self.buf.len() }

    pub fn is_empty(&self) -> bool { self.buf.is_empty() }

    /// The newest `n` bars, oldest first.
    pub fn tail(&self, n: usize) -> Vec<Bar> {
        let n = n.min(self.buf.len());
        self.buf.iter().skip(self.buf.len() - n).copied().collect()
    }

    /// Bars with `t` in [from, to), oldest first.
    pub fn range(&self, from: i64, to: i64) -> Vec<Bar> {
        self.buf.iter().filter(|b| b.t >= from && b.t < to).copied().collect()
    }

    /// Bulk load at boot (oldest first). Keeps only the last `cap`.
    pub fn load(&mut self, bars: &[Bar]) {
        self.buf.clear();
        let start = bars.len().saturating_sub(self.cap);
        for b in &bars[start..] {
            self.buf.push_back(*b);
        }
    }
}
