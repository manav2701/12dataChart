//! Agent annotations: the write half of the agent API.
//!
//! An agent that can only read a chart is a reader. An agent that can draw on
//! the chart a human is watching is a participant — and that is the whole
//! point of the swarm idea. Annotations land here, are broadcast to every
//! connected browser, and are drawn by the same renderer that draws the
//! candles, so a human sees an agent's reasoning appear in place.
//!
//! Bounded on purpose: a runaway agent in a loop must not be able to exhaust
//! memory or bury the chart, so the store is a ring per symbol.

use parking_lot::RwLock;
use serde::{Deserialize, Serialize};
use std::collections::VecDeque;
use std::sync::atomic::{AtomicU64, Ordering};

/// Per-symbol cap. Oldest annotations fall off the back.
pub const MAX_PER_SYMBOL: usize = 200;
pub const MAX_TEXT: usize = 280;

#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "lowercase")]
pub enum Shape {
    /// A point on the chart at (t, price).
    Marker,
    /// A horizontal line at `price`, spanning the view.
    Level,
    /// A rectangle from (t, price) to (t2, price2).
    Zone,
    /// A segment from (t, price) to (t2, price2).
    Trend,
    /// Text pinned at (t, price) with no mark.
    Note,
}

impl Shape {
    /// Which extra fields this shape requires. Validated on write so a
    /// half-specified zone can never reach the renderer.
    fn needs_second_point(self) -> bool {
        matches!(self, Shape::Zone | Shape::Trend)
    }
}

/// What an agent posts. Deliberately small: anything an LLM has to fill in
/// correctly on the first try should be short.
#[derive(Deserialize)]
pub struct NewAnnotation {
    pub symbol: String,
    #[serde(default)]
    pub interval: Option<String>,
    pub shape: Shape,
    pub t: i64,
    pub price: f64,
    #[serde(default)]
    pub t2: Option<i64>,
    #[serde(default)]
    pub price2: Option<f64>,
    pub text: String,
    #[serde(default)]
    pub author: Option<String>,
    /// "bull", "bear" or "info". Not a hex colour: the chart owns its palette,
    /// and an agent picking #00ff00 would wreck the theme.
    #[serde(default)]
    pub tone: Option<String>,
    #[serde(default)]
    pub confidence: Option<f64>,
}

#[derive(Clone, Debug, Serialize)]
pub struct Annotation {
    pub id: u64,
    pub symbol: String,
    pub interval: String,
    pub shape: Shape,
    pub t: i64,
    pub price: f64,
    pub t2: Option<i64>,
    pub price2: Option<f64>,
    pub text: String,
    pub author: String,
    pub tone: &'static str,
    pub confidence: Option<f64>,
    pub created_at: i64,
}

pub struct Annotations {
    by_symbol: Vec<VecDeque<Annotation>>,
    next_id: AtomicU64,
}

impl Annotations {
    pub fn new(symbols: usize) -> Self {
        Annotations {
            by_symbol: (0..symbols).map(|_| VecDeque::with_capacity(32)).collect(),
            next_id: AtomicU64::new(1),
        }
    }

    /// Validate, normalise and store. Returns the stored annotation so the
    /// caller can broadcast exactly what readers will see.
    pub fn add(&mut self, sym: u16, n: NewAnnotation, now: i64) -> Result<Annotation, &'static str> {
        if !n.price.is_finite() {
            return Err("price must be a finite number");
        }
        if n.t <= 0 {
            return Err("t must be a unix timestamp in milliseconds");
        }
        let text = n.text.trim();
        if text.is_empty() {
            return Err("text must not be empty");
        }
        if n.shape.needs_second_point() && (n.t2.is_none() || n.price2.is_none()) {
            return Err("zone and trend shapes require t2 and price2");
        }
        if let Some(p2) = n.price2 {
            if !p2.is_finite() {
                return Err("price2 must be a finite number");
            }
        }
        if let Some(c) = n.confidence {
            if !(0.0..=1.0).contains(&c) {
                return Err("confidence must be between 0 and 1");
            }
        }

        let tone = match n.tone.as_deref().map(str::trim) {
            Some("bull") | Some("bullish") | Some("long") => "bull",
            Some("bear") | Some("bearish") | Some("short") => "bear",
            _ => "info",
        };

        // Truncate on a char boundary; slicing bytes would panic on the first
        // agent that sends an emoji.
        let text: String = text.chars().take(MAX_TEXT).collect();
        let author: String = n
            .author
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("agent")
            .chars()
            .take(48)
            .collect();

        let a = Annotation {
            id: self.next_id.fetch_add(1, Ordering::Relaxed),
            symbol: n.symbol,
            interval: n.interval.unwrap_or_else(|| "1min".into()),
            shape: n.shape,
            t: n.t,
            price: n.price,
            t2: n.t2,
            price2: n.price2,
            text,
            author,
            tone,
            confidence: n.confidence,
            created_at: now,
        };

        let q = &mut self.by_symbol[sym as usize];
        if q.len() == MAX_PER_SYMBOL {
            q.pop_front();
        }
        q.push_back(a.clone());
        Ok(a)
    }

    pub fn list(&self, sym: u16) -> Vec<Annotation> {
        self.by_symbol[sym as usize].iter().cloned().collect()
    }

    pub fn clear(&mut self, sym: u16) -> usize {
        let q = &mut self.by_symbol[sym as usize];
        let n = q.len();
        q.clear();
        n
    }

    pub fn remove(&mut self, sym: u16, id: u64) -> bool {
        let q = &mut self.by_symbol[sym as usize];
        match q.iter().position(|a| a.id == id) {
            Some(i) => {
                q.remove(i);
                true
            }
            None => false,
        }
    }
}

/// Thread-safe wrapper the Hub holds.
pub type AnnoStore = RwLock<Annotations>;

#[cfg(test)]
mod tests {
    use super::*;

    fn req(shape: Shape) -> NewAnnotation {
        NewAnnotation {
            symbol: "BTC/USD".into(),
            interval: None,
            shape,
            t: 1_700_000_000_000,
            price: 100.0,
            t2: None,
            price2: None,
            text: "  breakout  ".into(),
            author: None,
            tone: Some("bullish".into()),
            confidence: Some(0.7),
        }
    }

    #[test]
    fn normalises_a_marker() {
        let mut a = Annotations::new(1);
        let got = a.add(0, req(Shape::Marker), 1).unwrap();
        assert_eq!(got.text, "breakout", "text must be trimmed");
        assert_eq!(got.tone, "bull", "bullish must map onto the palette's bull");
        assert_eq!(got.author, "agent");
        assert_eq!(got.interval, "1min");
        assert_eq!(a.list(0).len(), 1);
    }

    #[test]
    fn rejects_incomplete_shapes() {
        let mut a = Annotations::new(1);
        let e = a.add(0, req(Shape::Zone), 1).unwrap_err();
        assert!(e.contains("t2"), "{e}");
        let mut ok = req(Shape::Zone);
        ok.t2 = Some(1_700_000_060_000);
        ok.price2 = Some(110.0);
        assert!(a.add(0, ok, 1).is_ok());
    }

    #[test]
    fn rejects_bad_numbers() {
        let mut a = Annotations::new(1);
        let mut n = req(Shape::Marker);
        n.price = f64::NAN;
        assert!(a.add(0, n, 1).is_err());
        let mut n = req(Shape::Marker);
        n.confidence = Some(5.0);
        assert!(a.add(0, n, 1).is_err());
        let mut n = req(Shape::Marker);
        n.text = "   ".into();
        assert!(a.add(0, n, 1).is_err());
    }

    #[test]
    fn truncates_on_a_char_boundary() {
        let mut a = Annotations::new(1);
        let mut n = req(Shape::Marker);
        n.text = "🚀".repeat(400);
        let got = a.add(0, n, 1).unwrap();
        assert_eq!(got.text.chars().count(), MAX_TEXT);
    }

    #[test]
    fn ring_is_bounded() {
        let mut a = Annotations::new(1);
        for _ in 0..MAX_PER_SYMBOL + 50 {
            a.add(0, req(Shape::Marker), 1).unwrap();
        }
        assert_eq!(a.list(0).len(), MAX_PER_SYMBOL);
        // The survivors must be the newest ones.
        assert!(a.list(0)[0].id > 50);
    }

    #[test]
    fn remove_and_clear() {
        let mut a = Annotations::new(1);
        let id = a.add(0, req(Shape::Marker), 1).unwrap().id;
        assert!(a.remove(0, id));
        assert!(!a.remove(0, id));
        a.add(0, req(Shape::Marker), 1).unwrap();
        assert_eq!(a.clear(0), 1);
        assert!(a.list(0).is_empty());
    }
}
