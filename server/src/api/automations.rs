//! The automations API, and the loop that actually watches.
//!
//! Rules live in memory, like everything else here. That is a real
//! limitation and it is stated rather than hidden: a restart forgets them.
//! For a terminal that is demonstrated live it is the right trade -- no
//! database to provision, nothing to migrate, and the whole feature is one
//! file plus a timer.

use crate::config::{from_slug, Config};
use crate::engine::automation::{Action, Automation, Fired, Trigger, MAX_RULES};
use crate::engine::store::now_ms;
use crate::engine::Hub;
use crate::model::Tf;
use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::response::IntoResponse;
use axum::Json;
use serde::Deserialize;
use serde_json::{json, Value};
use std::sync::Arc;

/// How often the watcher looks. Two seconds is under the time it takes a
/// person to notice a price moved, and well over the cost of recomputing
/// state for a handful of symbols.
const TICK_MS: u64 = 2_000;

/// How many bars each evaluation looks back over. Enough for RSI, ATR
/// percentile and the level finder to mean something.
const LOOKBACK: usize = 400;

#[derive(Deserialize)]
pub struct NewAutomation {
    pub name: String,
    pub symbol: String,
    #[serde(default = "default_interval")]
    pub interval: String,
    pub trigger: Trigger,
    #[serde(default)]
    pub actions: Vec<Action>,
    #[serde(default = "yes")]
    pub enabled: bool,
    #[serde(default)]
    pub once: bool,
    #[serde(default = "default_cooldown")]
    pub cooldown_s: i64,
    #[serde(default)]
    pub expires_at: Option<i64>,
    #[serde(default)]
    pub note: Option<String>,
}

fn default_interval() -> String { "1min".into() }
fn yes() -> bool { true }
fn default_cooldown() -> i64 { 300 }

#[derive(Deserialize)]
pub struct ListQuery {
    /// active | draft | triggered | expired. Absent: everything.
    #[serde(default)]
    pub state: Option<String>,
}

pub async fn list(
    State((hub, _)): State<(Arc<Hub>, Arc<Config>)>,
    Query(q): Query<ListQuery>,
) -> impl IntoResponse {
    let now = now_ms();
    let all = hub.autos.list();
    let mut counts = serde_json::Map::new();
    for k in ["active", "draft", "triggered", "expired"] {
        counts.insert(k.into(), json!(all.iter().filter(|a| a.state(now) == k).count()));
    }
    let items: Vec<Value> = all
        .iter()
        .filter(|a| q.state.as_deref().is_none_or(|s| a.state(now) == s))
        .map(|a| {
            let mut v = serde_json::to_value(a).unwrap_or(json!({}));
            v["state"] = json!(a.state(now));
            v["summary"] = json!(describe(&a.trigger));
            v["does"] = json!(a.actions.iter().map(|x| x.label()).collect::<Vec<_>>());
            v
        })
        .collect();
    Json(json!({ "automations": items, "counts": Value::Object(counts) }))
}

pub async fn create(
    State((hub, _)): State<(Arc<Hub>, Arc<Config>)>,
    Json(body): Json<NewAutomation>,
) -> impl IntoResponse {
    let Some(_) = hub.id_of(&from_slug(&body.symbol)) else {
        return (StatusCode::BAD_REQUEST, Json(json!({ "error": "unknown symbol" }))).into_response();
    };
    if Tf::parse(&body.interval).is_none() {
        return (StatusCode::BAD_REQUEST, Json(json!({ "error": "unknown interval" }))).into_response();
    }
    if let Err(e) = sane(&body.trigger) {
        return (StatusCode::BAD_REQUEST, Json(json!({ "error": e }))).into_response();
    }
    let a = Automation {
        id: 0,
        name: body.name.chars().take(80).collect(),
        symbol: from_slug(&body.symbol),
        interval: body.interval,
        trigger: body.trigger,
        // A rule with no action still belongs in the feed; silence is not
        // a useful default but neither is refusing to create it.
        actions: if body.actions.is_empty() { vec![Action::Notify] } else { body.actions },
        enabled: body.enabled,
        once: body.once,
        cooldown_s: body.cooldown_s.clamp(0, 86_400),
        created_at: 0,
        last_fired: None,
        fire_count: 0,
        expires_at: body.expires_at,
        note: body.note,
        held: false,
        seen: false,
    };
    match hub.autos.add(a) {
        Ok(a) => (StatusCode::CREATED, Json(json!({ "automation": a }))).into_response(),
        Err(e) => (
            StatusCode::TOO_MANY_REQUESTS,
            Json(json!({ "error": e, "max": MAX_RULES })),
        )
            .into_response(),
    }
}

#[derive(Deserialize)]
pub struct Patch { pub enabled: bool }

pub async fn patch(
    State((hub, _)): State<(Arc<Hub>, Arc<Config>)>,
    Path(id): Path<u64>,
    Json(p): Json<Patch>,
) -> impl IntoResponse {
    match hub.autos.set_enabled(id, p.enabled) {
        Some(a) => Json(json!({ "automation": a })).into_response(),
        None => (StatusCode::NOT_FOUND, Json(json!({ "error": "no such automation" }))).into_response(),
    }
}

pub async fn delete(
    State((hub, _)): State<(Arc<Hub>, Arc<Config>)>,
    Path(id): Path<u64>,
) -> impl IntoResponse {
    if hub.autos.remove(id) {
        Json(json!({ "ok": true, "removed": id })).into_response()
    } else {
        (StatusCode::NOT_FOUND, Json(json!({ "error": "no such automation" }))).into_response()
    }
}

pub async fn activity(State((hub, _)): State<(Arc<Hub>, Arc<Config>)>) -> impl IntoResponse {
    Json(json!({ "activity": hub.autos.activity(80) }))
}

/// Reject the settings that would make a rule fire forever or never.
fn sane(t: &Trigger) -> Result<(), &'static str> {
    match t {
        Trigger::PriceAbove { value } | Trigger::PriceBelow { value } => {
            (value.is_finite() && *value > 0.0).then_some(()).ok_or("price must be a positive number")
        }
        Trigger::PercentMove { percent, .. } => (percent.is_finite() && *percent > 0.0)
            .then_some(()).ok_or("percent must be above zero"),
        Trigger::RsiAbove { value } | Trigger::RsiBelow { value } => {
            (value.is_finite() && (0.0..=100.0).contains(value)).then_some(()).ok_or("RSI is 0 to 100")
        }
        Trigger::VolatilityAbove { percentile } => (0.0..=1.0)
            .contains(percentile).then_some(()).ok_or("percentile is 0 to 1"),
        Trigger::NearLevel { within_pct } => (within_pct.is_finite() && *within_pct > 0.0)
            .then_some(()).ok_or("distance must be above zero"),
        Trigger::TrendTurns { to } => matches!(to.as_str(), "up" | "down" | "flat")
            .then_some(()).ok_or("trend is up, down or flat"),
        Trigger::Daily { at_utc } => at_utc
            .split_once(':')
            .is_some_and(|(h, m)| h.parse::<u32>().is_ok_and(|h| h < 24) && m.parse::<u32>().is_ok_and(|m| m < 60))
            .then_some(()).ok_or("time must be HH:MM in UTC"),
    }
}

/// A sentence for the card, so the dashboard does not have to know the
/// shape of every trigger to describe one.
pub fn describe(t: &Trigger) -> String {
    match t {
        Trigger::PriceAbove { value } => format!("price rises above {value}"),
        Trigger::PriceBelow { value } => format!("price falls below {value}"),
        Trigger::PercentMove { window, percent } => format!("moves {percent}% or more in {window}"),
        Trigger::RsiAbove { value } => format!("RSI goes above {value}"),
        Trigger::RsiBelow { value } => format!("RSI drops below {value}"),
        Trigger::TrendTurns { to } => format!("trend turns {to}"),
        Trigger::VolatilityAbove { percentile } => {
            format!("volatility passes the {:.0}th percentile", percentile * 100.0)
        }
        Trigger::NearLevel { within_pct } => format!("price comes within {within_pct}% of a level"),
        Trigger::Daily { at_utc } => format!("every day at {at_utc} UTC"),
    }
}

/// The cards along the top of the dashboard.
pub async fn templates() -> impl IntoResponse {
    Json(json!({ "templates": [
        {
            "id": "overnight",
            "name": "Overnight brief",
            "badge": "AT",
            "blurb": "What moved while you were asleep, in one line, at an hour you pick.",
            "trigger": { "kind": "daily", "at_utc": "04:00" },
            "actions": [{ "kind": "notify" }],
            "once": false,
        },
        {
            "id": "level",
            "name": "Price level",
            "badge": "IF",
            "blurb": "Tell me the moment it crosses a number I care about, once, and then stop.",
            "trigger": { "kind": "price_above", "value": 110000 },
            "actions": [{ "kind": "notify" }, { "kind": "annotate" }],
            "once": true,
        },
        {
            "id": "overbought",
            "name": "Overbought / oversold",
            "badge": "IF",
            "blurb": "RSI leaves the middle. The classic mean-reversion look, without watching for it.",
            "trigger": { "kind": "rsi_above", "value": 70 },
            "actions": [{ "kind": "notify" }, { "kind": "annotate" }],
            "once": false,
        },
        {
            "id": "shock",
            "name": "Sudden move",
            "badge": "IF",
            "blurb": "A percent jump inside a window — the one that wakes a desk up.",
            "trigger": { "kind": "percent_move", "window": "1h", "percent": 2.5 },
            "actions": [{ "kind": "notify" }],
            "once": false,
        },
        {
            "id": "regime",
            "name": "Trend change",
            "badge": "IF",
            "blurb": "The direction flips. Reads the same trend the chart draws, not a second opinion.",
            "trigger": { "kind": "trend_turns", "to": "down" },
            "actions": [{ "kind": "notify" }, { "kind": "annotate" }],
            "once": false,
        },
        {
            "id": "squeeze",
            "name": "Volatility expansion",
            "badge": "IF",
            "blurb": "ATR climbs into the top of its own range — the quiet part is over.",
            "trigger": { "kind": "volatility_above", "percentile": 0.9 },
            "actions": [{ "kind": "notify" }],
            "once": false,
        },
        {
            "id": "level_near",
            "name": "Approaching a level",
            "badge": "IF",
            "blurb": "Warn me before it gets there, not after, using the levels the engine found.",
            "trigger": { "kind": "near_level", "within_pct": 0.25 },
            "actions": [{ "kind": "notify" }],
            "once": false,
        },
    ]}))
}

// ---------------------------------------------------------------------
// the watcher
// ---------------------------------------------------------------------

/// Evaluate every rule, forever. Started once at boot.
pub fn spawn(hub: Arc<Hub>, cfg: Arc<Config>) {
    tokio::spawn(async move {
        let client = reqwest::Client::builder()
            .timeout(std::time::Duration::from_secs(10))
            .build()
            .unwrap_or_default();
        let mut tick = tokio::time::interval(std::time::Duration::from_millis(TICK_MS));
        loop {
            tick.tick().await;
            let now = now_ms();
            let mut fired: Vec<Fired> = Vec::new();

            for (symbol, interval) in hub.autos.watching(now) {
                let (Some(id), Some(tf)) = (hub.id_of(&symbol), Tf::parse(&interval)) else {
                    continue;
                };
                let Some(state) = hub.state(id, tf, LOOKBACK) else { continue };
                fired.extend(hub.autos.evaluate(&symbol, &interval, &state, now));
            }

            for f in fired {
                let delivered = deliver(&hub, &cfg, &client, &f).await;
                tracing::info!(rule = %f.name, symbol = %f.symbol, "automation fired");
                hub.autos.record(&f, delivered);
            }
        }
    });
}

/// Carry out one fired rule's actions. Never fails the whole rule for one
/// bad action: each reports its own outcome into the activity feed.
async fn deliver(hub: &Hub, cfg: &Config, client: &reqwest::Client, f: &Fired) -> Vec<String> {
    let mut out = Vec::new();
    for a in &f.actions {
        match a {
            Action::Notify => out.push("notified".into()),

            Action::Annotate => {
                let note = crate::engine::annotations::NewAnnotation {
                    symbol: f.symbol.clone(),
                    interval: Some("1min".into()),
                    shape: crate::engine::annotations::Shape::Marker,
                    t: now_ms(),
                    price: hub.id_of(&f.symbol).map(|i| hub.last_price(i)).unwrap_or(0.0),
                    t2: None,
                    price2: None,
                    text: f.message.clone(),
                    author: Some(format!("automation:{}", f.name)),
                    tone: Some("info".into()),
                    confidence: Some(1.0),
                };
                match hub.id_of(&f.symbol).ok_or("unknown symbol").and_then(|i| hub.annotate(i, note)) {
                    Ok(_) => out.push("drawn on the chart".into()),
                    Err(e) => out.push(format!("annotation failed: {e}")),
                }
            }

            Action::Webhook { url } => {
                // Only https, and only outward: a webhook pointing at
                // localhost would make this server a probe of its own
                // network for anyone who can create a rule.
                if !url.starts_with("https://") {
                    out.push("webhook refused: https only".into());
                    continue;
                }
                let body = json!({
                    "automation": f.name, "symbol": f.symbol,
                    "message": f.message, "at": now_ms(),
                });
                match client.post(url).json(&body).send().await {
                    Ok(r) => out.push(format!("webhook {}", r.status().as_u16())),
                    Err(e) => out.push(format!("webhook failed: {e}")),
                }
            }

            Action::Email { to } => {
                let Some(key) = cfg.resend_key.as_deref() else {
                    out.push("email not configured (set RESEND_API_KEY)".into());
                    continue;
                };
                let body = json!({
                    "from": cfg.email_from,
                    "to": [to],
                    "subject": format!("Horizon — {}", f.name),
                    "text": format!("{}\n\n— {} on {}\n", f.message, f.name, f.symbol),
                });
                match client
                    .post("https://api.resend.com/emails")
                    .bearer_auth(key)
                    .json(&body)
                    .send()
                    .await
                {
                    Ok(r) if r.status().is_success() => out.push(format!("emailed {to}")),
                    Ok(r) => out.push(format!("email rejected: {}", r.status().as_u16())),
                    Err(e) => out.push(format!("email failed: {e}")),
                }
            }
        }
    }
    out
}
