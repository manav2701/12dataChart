//! View commands: the chart as something an agent can drive.
//!
//! Everything the human can do with the toolbar — switch symbol, change
//! interval, add RSI, scroll to a span of history, open the forecast — is
//! also a small JSON document that goes out over the same broadcast channel
//! as bar closes and annotations.
//!
//! That choice is the whole point. The chat panel in the page is not special:
//! it posts a view command like anything else. So does Claude Desktop over
//! MCP, and so does a one-line `curl`. There is one way to drive the chart
//! and three things that use it, rather than a chatbot wired directly into
//! React state and an agent API that can only read.

use serde::{Deserialize, Serialize};

/// What the forecast should be doing.
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct HorizonView {
    pub on: Option<bool>,
    pub steps: Option<usize>,
    pub model: Option<String>,
    /// A price level to condition the cloud on, as the levels table does.
    pub touches_above: Option<f64>,
    pub touches_below: Option<f64>,
    /// Drop any conditioning and go back to the unconditional cloud.
    pub clear_condition: Option<bool>,
}

impl HorizonView {
    pub fn is_empty(&self) -> bool {
        self.on.is_none()
            && self.steps.is_none()
            && self.model.is_none()
            && self.touches_above.is_none()
            && self.touches_below.is_none()
            && self.clear_condition.is_none()
    }
}

/// One change to what is on screen. Every field is optional: a command says
/// only what it wants to change, so "add RSI" does not have to restate the
/// symbol, the interval and the scroll position, and two commands from two
/// agents compose instead of fighting.
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct ViewCmd {
    /// Slug or display name. `BTC-USD` and `BTC/USD` are both accepted.
    #[serde(default)]
    pub symbol: Option<String>,
    #[serde(default)]
    pub interval: Option<String>,
    /// Replace the indicator set entirely.
    #[serde(default)]
    pub indicators: Option<Vec<String>>,
    /// Or adjust it. `add` and `remove` are applied after `indicators`.
    #[serde(default)]
    pub add: Option<Vec<String>>,
    #[serde(default)]
    pub remove: Option<Vec<String>>,
    /// An absolute window, in epoch milliseconds.
    #[serde(default)]
    pub from: Option<i64>,
    #[serde(default)]
    pub to: Option<i64>,
    /// Or a relative one: "the last N milliseconds". Easier for an LLM to
    /// get right than two timestamps, and it is what people actually ask
    /// for — "the last two hours", not "12:14:33 to 14:14:33".
    #[serde(default)]
    pub last_ms: Option<i64>,
    #[serde(default)]
    pub horizon: Option<HorizonView>,
    /// How the bars are drawn: candlestick, line, area, bar, heikinAshi,
    /// renko and the rest. A person asking for "a line chart" is asking
    /// for this, and until now nothing could hear them.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub chart_type: Option<String>,

    /// Things to draw on the chart. The server says what and when; the
    /// browser resolves the prices, because it is the only side holding
    /// the bars that decide where a swing high actually is.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub draw: Option<Vec<super::draw::Draw>>,

    /// Snap back to the live edge at the default zoom.
    #[serde(default)]
    pub reset: Option<bool>,

    /// A panel to bring up on the terminal: "horizon", "replay", or
    /// "none" to put whatever is open away.
    ///
    /// Horizon and Replay began as pages of their own, which meant asking
    /// for a forecast navigated away from the chart you were asking
    /// about. They are panels over the terminal now, and this is how an
    /// agent opens one -- the same command the toolbar button sends.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub panel: Option<String>,
    /// A line to show on the chart saying what just happened and why, so a
    /// view that changed under the user's hands explains itself.
    #[serde(default)]
    pub note: Option<String>,
}

/// The longest note we will put on screen. Long enough for a sentence,
/// short enough that it cannot push the chart around.
pub const MAX_NOTE: usize = 160;

impl ViewCmd {
    /// True when the command would change nothing, so callers can refuse it
    /// rather than broadcasting an empty event to every connected browser.
    pub fn is_empty(&self) -> bool {
        self.symbol.is_none()
            && self.interval.is_none()
            && self.indicators.is_none()
            && self.add.is_none()
            && self.remove.is_none()
            && self.from.is_none()
            && self.to.is_none()
            && self.last_ms.is_none()
            && self.reset.is_none()
            && self.horizon.as_ref().is_none_or(|h| h.is_empty())
            && self.draw.as_ref().is_none_or(|d| d.is_empty())
            && self.chart_type.is_none()
    }

    /// Clamp anything a model could get wrong into a range the chart can
    /// survive. An LLM will eventually ask for 50,000 forecast steps or a
    /// window that ends before it starts, and the renderer should not be the
    /// thing that discovers it.
    pub fn sanitise(&mut self) {
        if let (Some(a), Some(b)) = (self.from, self.to) {
            if a > b {
                std::mem::swap(&mut self.from, &mut self.to);
            }
        }
        if let Some(l) = self.last_ms {
            // One second to one year.
            self.last_ms = Some(l.clamp(1_000, 365 * 86_400_000));
        }
        if let Some(h) = self.horizon.as_mut() {
            if let Some(s) = h.steps {
                h.steps = Some(s.clamp(5, 480));
            }
        }
        for list in [self.indicators.as_mut(), self.add.as_mut(), self.remove.as_mut()] {
            if let Some(v) = list {
                v.retain(|s| !s.trim().is_empty());
                v.truncate(12);
            }
        }
        if let Some(n) = self.note.as_mut() {
            if n.chars().count() > MAX_NOTE {
                // Cut on a character boundary; these come from a model and
                // may be any script.
                let end = n
                    .char_indices()
                    .nth(MAX_NOTE - 1)
                    .map(|(i, _)| i)
                    .unwrap_or(n.len());
                n.truncate(end);
                n.push('…');
            }
        }
    }

    /// A short description of what this command does, for a log line or for
    /// the agent that sent it to read back.
    pub fn summary(&self) -> String {
        let mut p: Vec<String> = Vec::new();
        if let Some(s) = &self.symbol {
            p.push(s.clone());
        }
        if let Some(i) = &self.interval {
            p.push(i.clone());
        }
        if let Some(v) = &self.indicators {
            p.push(if v.is_empty() { "no indicators".into() } else { v.join("+") });
        }
        if let Some(v) = &self.add {
            p.push(format!("+{}", v.join("+")));
        }
        if let Some(v) = &self.remove {
            p.push(format!("-{}", v.join("-")));
        }
        if self.last_ms.is_some() || self.from.is_some() {
            p.push("window".into());
        }
        if self.horizon.is_some() {
            p.push("horizon".into());
        }
        if let Some(c) = &self.chart_type {
            p.push(c.clone());
        }
        if let Some(v) = &self.draw {
            for d in v {
                p.push(format!("draw {}", d.tool));
            }
        }
        if self.reset == Some(true) {
            p.push("reset".into());
        }
        if p.is_empty() {
            "nothing".into()
        } else {
            p.join(" ")
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_empty_command_is_recognised() {
        assert!(ViewCmd::default().is_empty());
        assert!(ViewCmd { note: Some("hi".into()), ..Default::default() }.is_empty());
        assert!(!ViewCmd { interval: Some("5min".into()), ..Default::default() }.is_empty());
        // A horizon block present but blank still counts as empty.
        let v = ViewCmd { horizon: Some(HorizonView::default()), ..Default::default() };
        assert!(v.is_empty());
    }

    #[test]
    fn backwards_windows_are_swapped_not_rejected() {
        let mut v = ViewCmd { from: Some(900), to: Some(100), ..Default::default() };
        v.sanitise();
        assert_eq!((v.from, v.to), (Some(100), Some(900)));
    }

    #[test]
    fn a_model_cannot_ask_for_fifty_thousand_steps() {
        let mut v = ViewCmd {
            horizon: Some(HorizonView { steps: Some(50_000), ..Default::default() }),
            last_ms: Some(1),
            ..Default::default()
        };
        v.sanitise();
        assert_eq!(v.horizon.unwrap().steps, Some(480));
        assert_eq!(v.last_ms, Some(1_000));
    }

    #[test]
    fn notes_are_cut_on_character_boundaries() {
        let mut v = ViewCmd { note: Some("é".repeat(400)), ..Default::default() };
        v.sanitise();
        let n = v.note.unwrap();
        assert_eq!(n.chars().count(), MAX_NOTE);
        assert!(n.ends_with('…'));
    }

    #[test]
    fn summary_says_what_changed() {
        let v = ViewCmd {
            symbol: Some("BTC/USD".into()),
            interval: Some("5min".into()),
            add: Some(vec!["rsi14".into()]),
            ..Default::default()
        };
        assert_eq!(v.summary(), "BTC/USD 5min +rsi14");
        assert_eq!(ViewCmd::default().summary(), "nothing");
    }
}
