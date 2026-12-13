//! Drawing commands: "draw me a fib retracement from 13th dec to 14th dec".
//!
//! This exists because that sentence used to go to the language model, which
//! is the wrong place for it twice over. It is the most mechanical request a
//! person can make -- a tool name and two dates -- so a model adds latency,
//! a rate limit and a way to fail; and the free tier duly failed it two
//! different ways (a 429, and a 400 for malformed tool-call JSON).
//!
//! A drawing says WHAT and WHEN. It deliberately does not say at what price,
//! unless the person gave one. "Fib from Monday to Tuesday" means anchor it
//! to the swing high and low in that window, and the only place that knows
//! where those are is the browser holding the bars. So the price fields stay
//! empty here and the chart fills them in.

use serde::{Deserialize, Serialize};

/// One drawing to put on the chart.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
pub struct Draw {
    /// A TradeCanvas tool id: `fibRetracement`, `trendLine`, `rectangle`…
    pub tool: String,
    /// Window, epoch ms. Absent: the chart picks the visible range.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub from_t: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub to_t: Option<i64>,
    /// Prices, when the person named them. Absent: the chart reads the
    /// swing high and low of the window out of the bars it is drawing.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub from_price: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub to_price: Option<f64>,
    /// For the annotation tools.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
}

/// Spoken name -> TradeCanvas tool id, longest phrase first so "trend line"
/// is not eaten by "line".
const TOOLS: [(&str, &str); 34] = [
    ("fibonacci retracement", "fibRetracement"),
    ("fib retracement", "fibRetracement"),
    ("fibonacci extension", "fibExtension"),
    ("fib extension", "fibExtension"),
    ("fibonacci", "fibRetracement"),
    ("retracement", "fibRetracement"),
    ("retracemnt", "fibRetracement"),
    ("fib", "fibRetracement"),
    ("parallel channel", "parallelChannel"),
    ("regression channel", "regressionChannel"),
    ("channel", "parallelChannel"),
    ("horizontal line", "horizontalLine"),
    ("horizontal ray", "horizontalRay"),
    ("vertical line", "verticalLine"),
    ("trend line", "trendLine"),
    ("trendline", "trendLine"),
    ("long position", "longPosition"),
    ("short position", "shortPosition"),
    ("risk reward", "riskReward"),
    ("head and shoulders", "headAndShoulders"),
    ("price range", "priceRange"),
    ("date range", "dateRange"),
    ("pitchfork", "pitchfork"),
    ("gann fan", "gannFan"),
    ("gann box", "gannBox"),
    ("rectangle", "rectangle"),
    ("ellipse", "ellipse"),
    ("triangle", "triangle"),
    ("arrow", "arrow"),
    ("callout", "callout"),
    ("measure", "measure"),
    ("ray", "ray"),
    ("box", "rectangle"),
    ("circle", "ellipse"),
];

const MONTHS: [(&str, u32); 24] = [
    ("january", 1), ("jan", 1), ("february", 2), ("feb", 2),
    ("march", 3), ("mar", 3), ("april", 4), ("apr", 4),
    ("may", 5), ("mai", 5), ("june", 6), ("jun", 6),
    ("july", 7), ("jul", 7), ("august", 8), ("aug", 8),
    ("september", 9), ("sep", 9), ("october", 10), ("oct", 10),
    ("november", 11), ("nov", 11), ("december", 12), ("dec", 12),
];

/// Days from 1970-01-01 to y-m-d, proleptic Gregorian. Howard Hinnant's
/// `days_from_civil`: shifting the year to start in March makes the leap
/// day the last day of the year, so the month-length table is a line of
/// arithmetic instead of a lookup.
fn days_from_civil(y: i64, m: u32, d: u32) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400;
    let mp = ((m + 9) % 12) as i64;
    let doy = (153 * mp + 2) / 5 + d as i64 - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

pub fn civil_to_ms(y: i64, m: u32, d: u32) -> i64 {
    days_from_civil(y, m, d) * 86_400_000
}

/// Midnight UTC today, from a reference instant.
fn midnight(now_ms: i64) -> i64 {
    now_ms - now_ms.rem_euclid(86_400_000)
}

/// The year to assume for a date given without one. A date more than a
/// month ahead of `now` almost certainly meant last year -- someone saying
/// "December" in January means the December behind them.
fn year_for(now_ms: i64, m: u32, d: u32) -> i64 {
    let (y, _, _) = civil_from_ms(now_ms);
    let guess = civil_to_ms(y, m, d);
    if guess > now_ms + 31 * 86_400_000 { y - 1 } else { y }
}

/// Inverse of `days_from_civil`, same paper.
pub fn civil_from_ms(ms: i64) -> (i64, u32, u32) {
    let z = ms.div_euclid(86_400_000) + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let m = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    (if m <= 2 { y + 1 } else { y }, m, d)
}

/// Find a date in `words` starting at or after `from`. Accepts "13 dec",
/// "dec 13", "13th december", "today", "yesterday". Returns the epoch ms of
/// its midnight and the index just past it.
fn date_at(words: &[&str], from: usize, now_ms: i64) -> Option<(i64, usize)> {
    let day_of = |w: &str| -> Option<u32> {
        let s = w.trim_end_matches("th").trim_end_matches("st")
                 .trim_end_matches("nd").trim_end_matches("rd");
        s.parse::<u32>().ok().filter(|d| (1..=31).contains(d))
    };
    let month_of = |w: &str| MONTHS.iter().find(|(n, _)| *n == w).map(|(_, m)| *m);

    for i in from..words.len() {
        match words[i] {
            "today" | "now" => return Some((midnight(now_ms), i + 1)),
            "yesterday" => return Some((midnight(now_ms) - 86_400_000, i + 1)),
            _ => {}
        }
        // "13 dec" / "13th december"
        if let (Some(d), Some(m)) = (day_of(words[i]), words.get(i + 1).and_then(|w| month_of(w))) {
            return Some((civil_to_ms(year_for(now_ms, m, d), m, d), i + 2));
        }
        // "dec 13"
        if let (Some(m), Some(d)) = (month_of(words[i]), words.get(i + 1).and_then(|w| day_of(w))) {
            return Some((civil_to_ms(year_for(now_ms, m, d), m, d), i + 2));
        }
    }
    None
}

/// Parse a drawing out of an already-normalised, lowercased line.
///
/// `spot` tells a price apart from a day number: "at 101000" on a chart
/// trading near 101,000 is a price, "at 13" is not.
/// Split tokens like "to14th" into "to" and "14th".
///
/// Typed in a hurry, "to14th dec" is one word, and every date scanner that
/// splits on whitespace loses the second half of the range. This is the
/// literal typo that sent a drawing request to a language model, so it is
/// worth the six lines.
fn unglue(words: Vec<&str>) -> Vec<String> {
    let mut out = Vec::with_capacity(words.len() + 2);
    for w in words {
        let mut split = false;
        for p in ["to", "from", "till", "until"] {
            if let Some(rest) = w.strip_prefix(p) {
                if !rest.is_empty() && rest.starts_with(|c: char| c.is_ascii_digit()) {
                    out.push(p.to_string());
                    out.push(rest.to_string());
                    split = true;
                    break;
                }
            }
        }
        if !split {
            out.push(w.to_string());
        }
    }
    out
}

pub fn parse(line: &str, spot: f64, now_ms: i64) -> Option<Draw> {
    // A tool name alone is not a request: "the rsi channel is tight" should
    // not draw a channel. Something has to be asking.
    let asked = ["draw", "mark", "put", "add", "show", "place", "plot"]
        .iter()
        .any(|v| line.contains(v));
    if !asked {
        return None;
    }

    let (_, tool) = TOOLS.iter().find(|(name, _)| line.contains(name))?;
    let owned = unglue(line.split_whitespace().collect());
    let words: Vec<&str> = owned.iter().map(|s| s.as_str()).collect();
    let mut d = Draw { tool: (*tool).to_string(), ..Default::default() };

    if let Some((t0, next)) = date_at(&words, 0, now_ms) {
        d.from_t = Some(t0);
        // The second date ends the day, not starts it: "13th to 14th" means
        // through the end of the 14th, which is what a person means and what
        // makes a one-day range a day wide instead of zero.
        if let Some((t1, _)) = date_at(&words, next, now_ms) {
            d.to_t = Some(t1 + 86_400_000);
        }
    }

    // Prices, when named. Anything within 20x of spot is a price; a bare
    // "14" on a $101,000 chart is a date and is left alone.
    let lo = spot / 20.0;
    let hi = spot * 20.0;
    let mut prices = words.iter().filter_map(|w| w.parse::<f64>().ok())
        .filter(|v| spot > 0.0 && *v >= lo && *v <= hi);
    d.from_price = prices.next();
    d.to_price = prices.next();

    Some(d)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 2026-12-13T00:00:00Z
    const NOW: i64 = 1_797_120_000_000;

    #[test]
    fn civil_round_trips() {
        for (y, m, d) in [(1970, 1, 1), (2000, 2, 29), (2026, 12, 13), (1999, 12, 31)] {
            assert_eq!(civil_from_ms(civil_to_ms(y, m, d)), (y, m, d), "{y}-{m}-{d}");
        }
        assert_eq!(civil_to_ms(1970, 1, 1), 0);
    }

    #[test]
    fn the_sentence_that_started_this() {
        // Exactly as it was typed, including both typos: the misspelled
        // tool and the missing space in "to14th".
        let d = parse("can you draw me fib retracemtn from 13th dec to14th dec", 101_000.0, NOW)
            .expect("should parse");
        assert_eq!(d.tool, "fibRetracement");
        assert_eq!(d.from_t, Some(civil_to_ms(2026, 12, 13)));
        // Through the END of the 14th, so the window is a day wide.
        assert_eq!(d.to_t, Some(civil_to_ms(2026, 12, 15)));
        // No price was named, so the chart resolves the anchors from the bars.
        assert_eq!(d.from_price, None);
    }

    #[test]
    fn day_numbers_are_not_prices() {
        let d = parse("draw a trendline from 13 dec to 14 dec", 101_000.0, NOW).unwrap();
        assert_eq!(d.tool, "trendLine");
        assert_eq!(d.from_price, None, "13 and 14 are days, not dollars");
    }

    #[test]
    fn a_named_price_is_kept() {
        let d = parse("draw a horizontal line at 101500", 101_000.0, NOW).unwrap();
        assert_eq!(d.tool, "horizontalLine");
        assert_eq!(d.from_price, Some(101_500.0));
    }

    #[test]
    fn longer_tool_names_win() {
        assert_eq!(parse("draw a trend line", 1.0, NOW).unwrap().tool, "trendLine");
        assert_eq!(parse("draw a horizontal line", 1.0, NOW).unwrap().tool, "horizontalLine");
        assert_eq!(parse("draw a parallel channel", 1.0, NOW).unwrap().tool, "parallelChannel");
    }

    #[test]
    fn a_tool_word_without_a_verb_draws_nothing() {
        assert!(parse("the channel is getting tight", 1.0, NOW).is_none());
        assert!(parse("what is the fib level here", 1.0, NOW).is_none());
    }

    #[test]
    fn today_and_yesterday() {
        let d = parse("draw a rectangle from yesterday to today", 1.0, NOW).unwrap();
        assert_eq!(d.from_t, Some(civil_to_ms(2026, 12, 12)));
        assert_eq!(d.to_t, Some(civil_to_ms(2026, 12, 14)));
    }

    #[test]
    fn a_date_far_ahead_meant_last_year() {
        // Asking for "dec 30" on 13 Dec is this year; asking in January is not.
        let jan = civil_to_ms(2027, 1, 5);
        let d = parse("draw a ray from 20 dec to 21 dec", 1.0, jan).unwrap();
        assert_eq!(d.from_t, Some(civil_to_ms(2026, 12, 20)));
    }
}
