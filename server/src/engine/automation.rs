//! Automations: a condition the server watches, and what to do when it holds.
//!
//! The chart answers "what is happening". This answers "tell me when" --
//! the question you actually have at three in the morning, when you are
//! asleep and the thing you were waiting for happens anyway.
//!
//! Two decisions worth stating.
//!
//! **Triggers are edge-triggered, not level-triggered.** "RSI above 70"
//! fires once when it crosses, not every two seconds for the hour it stays
//! there. Each rule remembers whether its condition held last time it was
//! looked at, and only acts on the transition. Without this a single alert
//! becomes eighteen hundred emails overnight, which is how alerting systems
//! teach people to ignore them.
//!
//! **Everything is read off `MarketState`.** The engine already computes
//! trend, RSI, ATR percentile, levels and windowed changes for the chart;
//! recomputing any of it here would be a second implementation to keep in
//! step with the first, and they would drift.

use crate::engine::state::MarketState;
use parking_lot::RwLock;
use serde::{Deserialize, Serialize};
use std::collections::VecDeque;
use std::sync::atomic::{AtomicU64, Ordering};

/// How many fired events we keep for the activity feed. A ring, because an
/// automation left running for a week must not grow without bound.
const ACTIVITY_CAP: usize = 400;
/// A hard ceiling on rules, so a loop creating them cannot exhaust memory.
pub const MAX_RULES: usize = 200;

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum Trigger {
    /// Price crosses up through a level.
    PriceAbove { value: f64 },
    /// Price crosses down through a level.
    PriceBelow { value: f64 },
    /// Absolute move over one of the state's windows ("1h", "24h"...).
    PercentMove { window: String, percent: f64 },
    RsiAbove { value: f64 },
    RsiBelow { value: f64 },
    /// Trend direction becomes "up", "down" or "flat".
    TrendTurns { to: String },
    /// ATR percentile over the analysed window, 0..1.
    VolatilityAbove { percentile: f64 },
    /// Price comes within `within_pct` of any level the engine found.
    NearLevel { within_pct: f64 },
    /// Once a day at a UTC wall-clock time. This is the overnight digest:
    /// it does not watch anything, it just reports at an hour you choose.
    Daily { at_utc: String },
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum Action {
    /// Activity feed only. Always available, never fails.
    Notify,
    Email { to: String },
    Webhook { url: String },
    /// Write it onto the chart itself, where a human watching will see it.
    Annotate,
}

impl Action {
    pub fn label(&self) -> String {
        match self {
            Action::Notify => "notify".into(),
            Action::Email { to } => format!("email {to}"),
            Action::Webhook { .. } => "webhook".into(),
            Action::Annotate => "annotate".into(),
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Automation {
    pub id: u64,
    pub name: String,
    /// Display name, e.g. "BTC/USD".
    pub symbol: String,
    pub interval: String,
    pub trigger: Trigger,
    pub actions: Vec<Action>,
    pub enabled: bool,
    /// Turn itself off after firing once. The default for a price alert:
    /// you wanted to know, you now know.
    pub once: bool,
    /// Seconds to stay quiet after firing, for rules that are not `once`.
    pub cooldown_s: i64,
    pub created_at: i64,
    pub last_fired: Option<i64>,
    pub fire_count: u32,
    pub expires_at: Option<i64>,
    #[serde(default)]
    pub note: Option<String>,

    /// Whether the condition held when last evaluated. Not user-facing:
    /// this is what makes the rule edge-triggered rather than a siren.
    /// Crate-visible so the API can build a rule, but never serialised:
    /// this is bookkeeping, not something a caller sets.
    #[serde(skip)]
    pub(crate) held: bool,
    /// Whether it has ever been evaluated. A rule created while its
    /// condition is ALREADY true must not fire immediately -- "tell me if
    /// BTC goes above 100k" when it is already at 101k means the next
    /// crossing, not right now.
    #[serde(skip)]
    pub(crate) seen: bool,
}

impl Automation {
    /// Which tab it belongs in.
    pub fn state(&self, now: i64) -> &'static str {
        if self.expires_at.is_some_and(|e| now >= e) {
            "expired"
        } else if !self.enabled {
            "draft"
        } else if self.fire_count > 0 {
            "triggered"
        } else {
            "active"
        }
    }

    fn ready(&self, now: i64) -> bool {
        if !self.enabled || self.expires_at.is_some_and(|e| now >= e) {
            return false;
        }
        match self.last_fired {
            Some(t) => now - t >= self.cooldown_s.max(0) * 1000,
            None => true,
        }
    }

    /// Does the condition hold right now, and what would we say about it?
    fn test(&self, s: &MarketState, now: i64) -> Option<String> {
        match &self.trigger {
            Trigger::PriceAbove { value } => (s.price > *value)
                .then(|| format!("{} crossed above {:.2}, now {:.2}", s.symbol, value, s.price)),
            Trigger::PriceBelow { value } => (s.price < *value)
                .then(|| format!("{} fell below {:.2}, now {:.2}", s.symbol, value, s.price)),
            Trigger::PercentMove { window, percent } => s
                .changes
                .iter()
                .find(|c| c.window == window)
                .filter(|c| c.pct.abs() >= *percent)
                .map(|c| {
                    format!("{} moved {:+.2}% over {}, now {:.2}", s.symbol, c.pct, window, s.price)
                }),
            Trigger::RsiAbove { value } => (s.momentum_rsi14.is_finite()
                && s.momentum_rsi14 > *value)
                .then(|| format!("{} RSI reached {:.1}, above {:.0}", s.symbol, s.momentum_rsi14, value)),
            Trigger::RsiBelow { value } => (s.momentum_rsi14.is_finite()
                && s.momentum_rsi14 < *value)
                .then(|| format!("{} RSI fell to {:.1}, below {:.0}", s.symbol, s.momentum_rsi14, value)),
            Trigger::TrendTurns { to } => (s.trend.direction == to).then(|| {
                format!(
                    "{} trend turned {} ({:.0}% strength, slope {:+.3}%)",
                    s.symbol, to, s.trend.strength * 100.0, s.trend.slope_pct
                )
            }),
            Trigger::VolatilityAbove { percentile } => (s.volatility.percentile >= *percentile)
                .then(|| {
                    format!(
                        "{} volatility at the {:.0}th percentile, ATR {:.2}% of price",
                        s.symbol, s.volatility.percentile * 100.0, s.volatility.atr_pct
                    )
                }),
            Trigger::NearLevel { within_pct } => s
                .levels
                .iter()
                .map(|l| (l, ((s.price - l.price) / l.price * 100.0).abs()))
                .filter(|(_, d)| d <= within_pct)
                .min_by(|a, b| a.1.total_cmp(&b.1))
                .map(|(l, d)| {
                    format!("{} is within {:.2}% of {} at {:.2}", s.symbol, d, l.kind, l.price)
                }),
            Trigger::Daily { at_utc } => {
                let (h, m) = parse_hhmm(at_utc)?;
                let due = midnight_utc(now) + (h as i64 * 60 + m as i64) * 60_000;
                // Due today, and we have not already reported today.
                if now < due {
                    return None;
                }
                if self.last_fired.is_some_and(|t| t >= midnight_utc(now)) {
                    return None;
                }
                Some(format!("Daily brief for {} — {}", s.symbol, s.narrative))
            }
        }
    }
}

fn parse_hhmm(s: &str) -> Option<(u32, u32)> {
    let (h, m) = s.split_once(':')?;
    let (h, m) = (h.trim().parse::<u32>().ok()?, m.trim().parse::<u32>().ok()?);
    (h < 24 && m < 60).then_some((h, m))
}

fn midnight_utc(now: i64) -> i64 {
    now - now.rem_euclid(86_400_000)
}

/// One thing that happened, for the activity feed.
#[derive(Clone, Debug, Serialize)]
pub struct Activity {
    pub id: u64,
    pub automation_id: u64,
    pub name: String,
    pub symbol: String,
    pub at: i64,
    pub message: String,
    /// What each action did, successes and failures alike. An alert whose
    /// email silently failed is worse than no alert, so the feed says.
    pub delivered: Vec<String>,
}

/// What the runner must do outside the lock: network calls, mostly.
pub struct Fired {
    pub automation_id: u64,
    pub name: String,
    pub symbol: String,
    pub message: String,
    pub actions: Vec<Action>,
}

#[derive(Default)]
pub struct AutomationStore {
    rules: RwLock<Vec<Automation>>,
    activity: RwLock<VecDeque<Activity>>,
    next_id: AtomicU64,
    next_act: AtomicU64,
}

impl AutomationStore {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn list(&self) -> Vec<Automation> {
        self.rules.read().clone()
    }

    pub fn get(&self, id: u64) -> Option<Automation> {
        self.rules.read().iter().find(|a| a.id == id).cloned()
    }

    pub fn add(&self, mut a: Automation) -> Result<Automation, &'static str> {
        let mut rules = self.rules.write();
        if rules.len() >= MAX_RULES {
            return Err("too many automations");
        }
        a.id = self.next_id.fetch_add(1, Ordering::Relaxed) + 1;
        a.created_at = crate::engine::store::now_ms();
        a.fire_count = 0;
        a.last_fired = None;
        a.held = false;
        a.seen = false;
        rules.push(a.clone());
        Ok(a)
    }

    pub fn set_enabled(&self, id: u64, on: bool) -> Option<Automation> {
        let mut rules = self.rules.write();
        let a = rules.iter_mut().find(|a| a.id == id)?;
        a.enabled = on;
        // Re-arm on enable: a rule switched back on should look at the
        // world fresh rather than fire on a condition it was already in.
        a.seen = false;
        a.held = false;
        Some(a.clone())
    }

    pub fn remove(&self, id: u64) -> bool {
        let mut rules = self.rules.write();
        let before = rules.len();
        rules.retain(|a| a.id != id);
        rules.len() != before
    }

    pub fn activity(&self, limit: usize) -> Vec<Activity> {
        self.activity.read().iter().rev().take(limit).cloned().collect()
    }

    pub fn record(&self, f: &Fired, delivered: Vec<String>) {
        let mut log = self.activity.write();
        if log.len() >= ACTIVITY_CAP {
            log.pop_front();
        }
        log.push_back(Activity {
            id: self.next_act.fetch_add(1, Ordering::Relaxed) + 1,
            automation_id: f.automation_id,
            name: f.name.clone(),
            symbol: f.symbol.clone(),
            at: crate::engine::store::now_ms(),
            message: f.message.clone(),
            delivered,
        });
    }

    /// Which symbol+interval pairs need a `MarketState` computed this pass.
    pub fn watching(&self, now: i64) -> Vec<(String, String)> {
        let mut v: Vec<(String, String)> = self
            .rules
            .read()
            .iter()
            .filter(|a| a.ready(now))
            .map(|a| (a.symbol.clone(), a.interval.clone()))
            .collect();
        v.sort();
        v.dedup();
        v
    }

    /// Evaluate every rule watching this symbol+interval against one state.
    ///
    /// Returns what fired. Side effects are the caller's job: this holds a
    /// write lock, and sending an email under a lock would stall every
    /// other rule behind the slowest SMTP server in the world.
    pub fn evaluate(&self, symbol: &str, interval: &str, s: &MarketState, now: i64) -> Vec<Fired> {
        let mut out = Vec::new();
        let mut rules = self.rules.write();
        for a in rules.iter_mut() {
            if a.symbol != symbol || a.interval != interval || !a.ready(now) {
                continue;
            }
            let hit = a.test(s, now);
            let holds = hit.is_some();
            let was = a.held;
            let first_look = !a.seen;
            a.held = holds;
            a.seen = true;

            // The edge, and never on the first look.
            if !holds || was || first_look {
                continue;
            }
            let Some(message) = hit else { continue };

            a.fire_count += 1;
            a.last_fired = Some(now);
            if a.once {
                a.enabled = false;
            }
            out.push(Fired {
                automation_id: a.id,
                name: a.name.clone(),
                symbol: a.symbol.clone(),
                message,
                actions: a.actions.clone(),
            });
        }
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::engine::state::{Range, Trend, Volatility};

    fn state(price: f64, rsi: f64) -> MarketState {
        MarketState {
            symbol: "BTC/USD".into(),
            interval: "1min",
            price,
            as_of: 0,
            bars_analysed: 500,
            trend: Trend {
                direction: "up", strength: 0.6, slope_pct: 0.01,
                ema_fast: price, ema_slow: price, price_vs_slow_pct: 0.0,
            },
            volatility: Volatility {
                atr: 1.0, atr_pct: 0.5, percentile: 0.5, direction: "steady",
            },
            momentum_rsi14: rsi,
            regime: "trending",
            changes: vec![],
            session_range: Range { high: price, low: price, position: 0.5 },
            levels: vec![],
            narrative: "quiet".into(),
        }
    }

    fn rule(trigger: Trigger) -> Automation {
        Automation {
            id: 0, name: "t".into(), symbol: "BTC/USD".into(), interval: "1min".into(),
            trigger, actions: vec![Action::Notify], enabled: true, once: false,
            cooldown_s: 0, created_at: 0, last_fired: None, fire_count: 0,
            expires_at: None, note: None, held: false, seen: false,
        }
    }

    #[test]
    fn a_rule_created_inside_its_own_condition_does_not_fire_at_once() {
        let s = AutomationStore::new();
        s.add(rule(Trigger::PriceAbove { value: 100.0 })).unwrap();
        // Already above when created: this is the next crossing, not now.
        assert!(s.evaluate("BTC/USD", "1min", &state(120.0, 50.0), 1).is_empty());
        // Comes back down, then crosses up: that is the edge.
        assert!(s.evaluate("BTC/USD", "1min", &state(90.0, 50.0), 2).is_empty());
        assert_eq!(s.evaluate("BTC/USD", "1min", &state(120.0, 50.0), 3).len(), 1);
    }

    #[test]
    fn it_fires_on_the_edge_and_not_once_a_tick_after() {
        let s = AutomationStore::new();
        s.add(rule(Trigger::RsiAbove { value: 70.0 })).unwrap();
        s.evaluate("BTC/USD", "1min", &state(100.0, 50.0), 1);
        assert_eq!(s.evaluate("BTC/USD", "1min", &state(100.0, 75.0), 2).len(), 1);
        // Still above 70 for the next hour; stays quiet.
        for t in 3..20 {
            assert!(s.evaluate("BTC/USD", "1min", &state(100.0, 80.0), t).is_empty());
        }
    }

    #[test]
    fn once_disables_itself() {
        let s = AutomationStore::new();
        let mut r = rule(Trigger::PriceAbove { value: 100.0 });
        r.once = true;
        let id = s.add(r).unwrap().id;
        s.evaluate("BTC/USD", "1min", &state(90.0, 50.0), 1);
        assert_eq!(s.evaluate("BTC/USD", "1min", &state(110.0, 50.0), 2).len(), 1);
        assert!(!s.get(id).unwrap().enabled, "a one-shot alert turns itself off");
        assert_eq!(s.get(id).unwrap().state(3), "draft");
    }

    #[test]
    fn a_cooldown_keeps_it_quiet() {
        let s = AutomationStore::new();
        let mut r = rule(Trigger::PriceAbove { value: 100.0 });
        r.cooldown_s = 60;
        s.add(r).unwrap();
        s.evaluate("BTC/USD", "1min", &state(90.0, 50.0), 0);
        assert_eq!(s.evaluate("BTC/USD", "1min", &state(110.0, 50.0), 1_000).len(), 1);
        s.evaluate("BTC/USD", "1min", &state(90.0, 50.0), 2_000);
        // Inside the cooldown the rule is not even looked at.
        assert!(s.evaluate("BTC/USD", "1min", &state(110.0, 50.0), 3_000).is_empty());
        // Past it, it works again.
        s.evaluate("BTC/USD", "1min", &state(90.0, 50.0), 70_000);
        assert_eq!(s.evaluate("BTC/USD", "1min", &state(110.0, 50.0), 80_000).len(), 1);
    }

    #[test]
    fn hhmm_is_read_strictly() {
        assert_eq!(parse_hhmm("07:30"), Some((7, 30)));
        assert_eq!(parse_hhmm("23:59"), Some((23, 59)));
        assert_eq!(parse_hhmm("24:00"), None);
        assert_eq!(parse_hhmm("7"), None);
    }

    #[test]
    fn states_map_to_the_tabs() {
        let mut r = rule(Trigger::PriceAbove { value: 1.0 });
        assert_eq!(r.state(0), "active");
        r.fire_count = 1;
        assert_eq!(r.state(0), "triggered");
        r.enabled = false;
        assert_eq!(r.state(0), "draft");
        r.expires_at = Some(10);
        assert_eq!(r.state(20), "expired");
    }
}
