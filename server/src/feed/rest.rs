use crate::model::{Bar, Tf};
use serde::Deserialize;
use std::collections::HashMap;

const API: &str = "https://api.twelvedata.com";

#[derive(Deserialize)]
struct TsResponse {
    #[serde(default)]
    values: Vec<TsValue>,
    #[serde(default)]
    status: Option<String>,
    #[serde(default)]
    message: Option<String>,
}

#[derive(Deserialize)]
struct TsValue {
    datetime: String,
    open: String,
    high: String,
    low: String,
    close: String,
    #[serde(default)]
    volume: Option<String>,
}

#[derive(Deserialize)]
struct BatchEnvelope {
    #[serde(default)]
    data: HashMap<String, BatchItem>,
}

#[derive(Deserialize)]
struct BatchItem {
    #[serde(default)]
    response: Option<TsResponse>,
    #[serde(default)]
    status: Option<String>,
}

/// One round trip for every symbol. Credits are per-minute, so this runs once
/// at boot and the result is cached on disk; it is never refetched.
pub async fn backfill_batch(
    api_key: &str,
    symbols: &[String],
    tf: Tf,
    outputsize: usize,
) -> anyhow::Result<HashMap<String, Vec<Bar>>> {
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(30))
        .build()?;

    let mut body = serde_json::Map::new();
    for (i, s) in symbols.iter().enumerate() {
        body.insert(
            format!("r{i}"),
            serde_json::json!({
                "url": format!(
                    "/time_series?symbol={}&interval={}&outputsize={}&order=asc&timezone=UTC",
                    urlencode(s), tf.label(), outputsize
                )
            }),
        );
    }

    let resp = client
        .post(format!("{API}/batch"))
        .header("Authorization", format!("apikey {api_key}"))
        .json(&serde_json::Value::Object(body))
        .send()
        .await?;

    let status = resp.status();
    let text = resp.text().await?;
    if !status.is_success() {
        anyhow::bail!("batch http {status}: {text}");
    }

    let env: BatchEnvelope = serde_json::from_str(&text)
        .map_err(|e| anyhow::anyhow!("batch parse: {e}; body starts: {}", &text[..text.len().min(300)]))?;

    let mut out = HashMap::new();
    for (i, s) in symbols.iter().enumerate() {
        let key = format!("r{i}");
        let Some(item) = env.data.get(&key) else { continue };
        let Some(r) = &item.response else {
            tracing::warn!(symbol = %s, status = ?item.status, "batch item had no response");
            continue;
        };
        if let Some(msg) = &r.message {
            tracing::warn!(symbol = %s, message = %msg, "backfill error");
            continue;
        }
        let bars = parse_values(&r.values);
        tracing::info!(symbol = %s, bars = bars.len(), "backfilled");
        out.insert(s.clone(), bars);
    }
    Ok(out)
}

fn parse_values(values: &[TsValue]) -> Vec<Bar> {
    let mut bars: Vec<Bar> = values
        .iter()
        .filter_map(|v| {
            Some(Bar {
                t: parse_dt(&v.datetime)?,
                o: v.open.parse().ok()?,
                h: v.high.parse().ok()?,
                l: v.low.parse().ok()?,
                c: v.close.parse().ok()?,
                v: v.volume.as_deref().and_then(|x| x.parse().ok()).unwrap_or(0.0),
            })
        })
        .collect();
    // order=asc is requested, but never trust it: the renderer assumes sorted.
    bars.sort_unstable_by_key(|b| b.t);
    bars
}

/// "2021-09-16 15:59:00" or "2021-09-16" -> unix ms (UTC).
fn parse_dt(s: &str) -> Option<i64> {
    let (date, time) = match s.split_once(['T', ' ']) {
        Some((d, t)) => (d, t),
        None => (s, "00:00:00"),
    };
    let mut d = date.split('-');
    let y: i64 = d.next()?.parse().ok()?;
    let mo: i64 = d.next()?.parse().ok()?;
    let da: i64 = d.next()?.parse().ok()?;
    let mut t = time.split(':');
    let h: i64 = t.next().unwrap_or("0").parse().unwrap_or(0);
    let mi: i64 = t.next().unwrap_or("0").parse().unwrap_or(0);
    let se: i64 = t.next().unwrap_or("0").parse().unwrap_or(0);
    Some((days_from_civil(y, mo, da) * 86400 + h * 3600 + mi * 60 + se) * 1000)
}

/// Howard Hinnant's days_from_civil.
fn days_from_civil(y: i64, m: i64, d: i64) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400;
    let mp = (m + 9) % 12;
    let doy = (153 * mp + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146097 + doe - 719468
}

fn urlencode(s: &str) -> String {
    s.replace('/', "%2F")
}

/// Deterministic synthetic history, so the renderer has 100k+ bars to scroll
/// through before the real feed is wired up.
pub fn synth_history(symbol: &str, tf: Tf, count: usize, end_ms: i64) -> Vec<Bar> {
    let mut price = super::synthetic::seed_price(symbol);
    let step = tf.ms();
    let start = end_ms - (count as i64) * step;
    let mut seed: u64 = symbol.bytes().fold(0xcbf29ce484222325u64, |h, b| {
        (h ^ b as u64).wrapping_mul(0x100000001b3)
    });
    let mut next = move || {
        seed ^= seed << 13;
        seed ^= seed >> 7;
        seed ^= seed << 17;
        (seed >> 11) as f64 / (1u64 << 53) as f64
    };

    // Walk backwards from the seed price so the newest bar lands near it.
    let mut rets = Vec::with_capacity(count);
    let mut vol = 0.0006f64;
    for _ in 0..count {
        vol = (vol * 0.995 + 0.0006 * 0.005 + if next() < 0.004 { 0.004 } else { 0.0 }).clamp(0.0002, 0.02);
        rets.push((next() - 0.5) * 2.0 * vol);
    }
    // Walk backwards to a start price such that the LAST bar lands on the seed.
    // Returns compound, so this is the product, not the sum -- using the sum
    // leaves history and the live feed on visibly different price levels.
    let mut prod = 1.0f64;
    for r in &rets {
        prod *= 1.0 + r;
    }
    price /= prod.max(1e-6);

    let anchor = price * prod.max(1e-6); // == the seed price
    let mut bars = Vec::with_capacity(count);
    for i in 0..count {
        let t = start + (i as i64) * step;
        let o = price;
        price *= 1.0 + rets[i];
        // Gentle pull toward the anchor. Without it a 120k-step random walk
        // wanders to half a million and the demo looks like nonsense.
        price += (anchor - price) * 0.0012;
        let c = price;
        let wick = (o.max(c)) * (0.0002 + next() * 0.0012);
        bars.push(Bar {
            t,
            o,
            h: o.max(c) + wick,
            l: o.min(c) - wick,
            c,
            v: 20.0 + next() * 180.0,
        });
    }
    bars
}
