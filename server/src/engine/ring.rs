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
    /// The bar occupying `t`, if we still hold it.
    ///
    /// Bars are dense -- quiet periods are flat-filled -- so this is a
    /// binary search over a sorted run, not a scan.
    pub fn at_mut(&mut self, t: i64) -> Option<&mut Bar> {
        let (mut lo, mut hi) = (0usize, self.buf.len());
        while lo < hi {
            let mid = (lo + hi) / 2;
            match self.buf[mid].t.cmp(&t) {
                std::cmp::Ordering::Less => lo = mid + 1,
                std::cmp::Ordering::Greater => hi = mid,
                std::cmp::Ordering::Equal => return self.buf.get_mut(mid),
            }
        }
        None
    }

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

    /// The `n` bars ending just before `t`, oldest first. This is what a
    /// chart asks for when the user scrolls off the left edge of what they
    /// already have, so it must never return the bar AT `t`: that one is
    /// already on screen and a duplicate makes the chart jump.
    pub fn before(&self, t: i64, n: usize) -> Vec<Bar> {
        let end = self.buf.partition_point(|b| b.t < t);
        let start = end.saturating_sub(n);
        self.buf.iter().skip(start).take(end - start).copied().collect()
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

#[cfg(test)]
mod tests {
    use super::*;

    fn bar(t: i64) -> Bar {
        Bar { t, o: 1.0, h: 1.0, l: 1.0, c: 1.0, v: 0.0 }
    }

    #[test]
    fn before_excludes_the_anchor_bar() {
        let mut r = Ring::new(100);
        for i in 0..10 {
            r.push(bar(i * 1000));
        }
        // The bar AT 5000 is already on the chart. Handing it back again is
        // what makes a paging chart stutter, so `before` is exclusive.
        assert_eq!(r.before(5000, 3).iter().map(|b| b.t).collect::<Vec<_>>(), vec![2000, 3000, 4000]);
        assert!(r.before(0, 5).is_empty(), "nothing is older than the first bar");
        assert_eq!(r.before(100_000, 4).len(), 4, "a t past the end pages from the newest");
        assert_eq!(r.before(3000, 99).len(), 3, "asking for more than exists returns what exists");
    }
}
