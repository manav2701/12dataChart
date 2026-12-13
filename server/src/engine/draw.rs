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
const TOOLS: [(&str, &str); 36] = [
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
    // "draw lines from 9pm to 9:30" -- a bare "line" after a drawing verb
    // is a trend line. It sits AFTER the compound names above, so
    // "horizontal line" and "vertical line" still win.
    ("lines", "trendLine"),
    ("line", "trendLine"),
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

/// Midnight at the START OF THE VIEWER'S DAY, returned in epoch ms.
///
/// Not midnight UTC. Someone in Dubai who says "half past nine" means half
/// past nine where they are standing, and resolving that against UTC put
/// every spoken time four hours from where they meant it -- the whole
/// request landing in the wrong place with nothing on screen to say why.
/// `tz_min` is the viewer's offset from UTC in minutes (+240 for Dubai),
/// sent by the browser; zero is UTC, which is what an agent with no
/// opinion gets.
fn midnight(now_ms: i64, tz_min: i64) -> i64 {
    let local = now_ms + tz_min * 60_000;
    local - local.rem_euclid(86_400_000) - tz_min * 60_000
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

/// A clock time in one token: "9pm", "930pm", "9:30pm", "21:30", "9am".
/// Returns minutes past midnight.
///
/// Speech and hurried typing give times far more often than dates --
/// "from 9pm last night to 930pm" -- and a parser that only knows
/// calendar dates hands all of it to a language model.
pub(crate) fn time_at(w: &str) -> Option<i64> {
    time_of(w, false)
}

/// `bare_ok` admits "937" and "1015" as clock times.
///
/// On its own a bare number is a price or a day of the month, so this is
/// off by default. But after "from", "to" or "at" there is nothing else a
/// four-digit number can be, and people type the colon far less often than
/// a parser written by someone looking at a keyboard expects. Dropping
/// "937" silently was worse than guessing: half the range vanished and the
/// drawing was anchored to whatever happened to be on screen.
pub(crate) fn time_of(w: &str, bare_ok: bool) -> Option<i64> {
    let (body, pm, am) = if let Some(b) = w.strip_suffix("pm") {
        (b, true, false)
    } else if let Some(b) = w.strip_suffix("am") {
        (b, false, true)
    } else {
        (w, false, false)
    };
    if body.is_empty() {
        return None;
    }
    let (h, m) = if let Some((a, b)) = body.split_once(':') {
        (a.parse::<i64>().ok()?, b.parse::<i64>().ok()?)
    } else {
        let n: i64 = body.parse().ok()?;
        match body.len() {
            // Bare digits are only a time when something marked them as
            // one. "930pm" is half past nine; "930" on its own is a price.
            3 | 4 if pm || am || bare_ok => (n / 100, n % 100),
            1 | 2 if pm || am => (n, 0),
            // 24-hour, but only with a colon, handled above. A bare "21"
            // is a day of the month far more often than nine at night.
            _ => return None,
        }
    };
    if h > 23 || m > 59 {
        return None;
    }
    let h = if pm && h < 12 { h + 12 } else if am && h == 12 { 0 } else { h };
    Some(h * 60 + m)
}

/// Find a date in `words` starting at or after `from`. Accepts "13 dec",
/// "dec 13", "13th december", "today", "yesterday". Returns the epoch ms of
/// its midnight and the index just past it.
fn date_at(words: &[&str], from: usize, now_ms: i64, tz_min: i64) -> Option<(i64, usize)> {
    let day_of = |w: &str| -> Option<u32> {
        let s = w.trim_end_matches("th").trim_end_matches("st")
                 .trim_end_matches("nd").trim_end_matches("rd");
        s.parse::<u32>().ok().filter(|d| (1..=31).contains(d))
    };
    let month_of = |w: &str| MONTHS.iter().find(|(n, _)| *n == w).map(|(_, m)| *m);

    for i in from..words.len() {
        match words[i] {
            "today" | "now" => return Some((midnight(now_ms, tz_min), i + 1)),
            "yesterday" => return Some((midnight(now_ms, tz_min) - 86_400_000, i + 1)),
            _ => {}
        }
        // Only a word that introduces a range licenses a bare number as a
        // time, so "draw a line at 101500" is still a price.
        let bare_ok = i > 0
            && matches!(words[i - 1], "from" | "to" | "till" | "until" | "at" | "between" | "and");
        // A clock time, on a day the sentence may name afterwards:
        // "9pm last night", "930pm yesterday", otherwise today.
        if let Some(mins) = time_of(words[i], bare_ok) {
            let mut day = midnight(now_ms, tz_min);
            let mut next = i + 1;
            if words.get(i + 1) == Some(&"last") && words.get(i + 2) == Some(&"night") {
                day -= 86_400_000;
                next = i + 3;
            } else if words.get(i + 1) == Some(&"yesterday") {
                day -= 86_400_000;
                next = i + 2;
            } else if day + mins * 60_000 > now_ms + 60_000 {
                // A time still ahead of us today was meant as last night.
                // A minute of slack, because "draw a line to 10:15" said at
                // 10:15:02 is this morning, not twenty-four hours ago.
                day -= 86_400_000;
            }
            return Some((day + mins * 60_000, next));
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

pub fn parse(line: &str, spot: f64, now_ms: i64, tz_min: i64) -> Option<Draw> {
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

    if let Some((t0, next)) = date_at(&words, 0, now_ms, tz_min) {
        d.from_t = Some(t0);
        if let Some((t1, _)) = date_at(&words, next, now_ms, tz_min) {
            // A second CALENDAR date means through the end of that day:
            // "13th to 14th" should be a day wide, not zero. A clock time
            // is already an instant and must be left exactly as given.
            let whole_day = (t1 + tz_min * 60_000).rem_euclid(86_400_000) == 0
                && (t0 + tz_min * 60_000).rem_euclid(86_400_000) == 0;
            let t1 = if whole_day { t1 + 86_400_000 } else { t1 };
            // A window is a window whichever order the words arrived in.
            //
            // Mixing a clock time with a date -- "930pm ... yesterday" --
            // could put the end before the start, and a backwards window is
            // not refused downstream: the browser sees `i1 <= i0`, quietly
            // falls back to whatever is on screen, and draws the shape
            // somewhere the person never asked for. That is indistinguishable
            // from the tool being broken, which is how it was reported.
            // Found by the fuzz test below, not by thinking about it.
            d.from_t = Some(t0.min(t1));
            d.to_t = Some(t0.max(t1));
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
    fn the_other_sentence_that_failed_in_production() {
        // "canm you draw lines from 9pm last night to n930pm" -- typos and
        // all, this went to the model and came back a 429.
        let d = parse("can you draw lines from 9pm last night to 930pm", 101_000.0, NOW + 9 * 3_600_000, 0)
            .expect("should parse");
        assert_eq!(d.tool, "trendLine");
        // 9pm the previous evening ...
        assert_eq!(d.from_t, Some(civil_to_ms(2026, 12, 12) + 21 * 3_600_000));
        // ... to half past nine that same evening, NOT a day later.
        assert_eq!(d.to_t, Some(civil_to_ms(2026, 12, 12) + 21 * 3_600_000 + 30 * 60_000));
    }

    #[test]
    fn clock_times_in_every_shape_people_type_them() {
        for (w, mins) in [
            ("9pm", Some(21 * 60)), ("930pm", Some(21 * 60 + 30)),
            ("9:30pm", Some(21 * 60 + 30)), ("9am", Some(9 * 60)),
            ("12am", Some(0)), ("12pm", Some(12 * 60)),
            ("21:30", Some(21 * 60 + 30)),
            // Bare numbers are not times: "14" is a day, "930" is a price.
            ("14", None), ("930", None), ("25pm", None), ("9:70pm", None),
        ] {
            assert_eq!(time_at(w), mins, "{w}");
        }
    }

    #[test]
    fn a_bare_line_still_loses_to_a_named_one() {
        assert_eq!(parse("draw a horizontal line", 1.0, NOW, 0).unwrap().tool, "horizontalLine");
        assert_eq!(parse("draw a vertical line", 1.0, NOW, 0).unwrap().tool, "verticalLine");
        assert_eq!(parse("draw some lines", 1.0, NOW, 0).unwrap().tool, "trendLine");
    }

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
        let d = parse("can you draw me fib retracemtn from 13th dec to14th dec", 101_000.0, NOW, 0)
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
        let d = parse("draw a trendline from 13 dec to 14 dec", 101_000.0, NOW, 0).unwrap();
        assert_eq!(d.tool, "trendLine");
        assert_eq!(d.from_price, None, "13 and 14 are days, not dollars");
    }

    #[test]
    fn a_named_price_is_kept() {
        let d = parse("draw a horizontal line at 101500", 101_000.0, NOW, 0).unwrap();
        assert_eq!(d.tool, "horizontalLine");
        assert_eq!(d.from_price, Some(101_500.0));
    }

    #[test]
    fn longer_tool_names_win() {
        assert_eq!(parse("draw a trend line", 1.0, NOW, 0).unwrap().tool, "trendLine");
        assert_eq!(parse("draw a horizontal line", 1.0, NOW, 0).unwrap().tool, "horizontalLine");
        assert_eq!(parse("draw a parallel channel", 1.0, NOW, 0).unwrap().tool, "parallelChannel");
    }

    #[test]
    fn a_tool_word_without_a_verb_draws_nothing() {
        assert!(parse("the channel is getting tight", 1.0, NOW, 0).is_none());
        assert!(parse("what is the fib level here", 1.0, NOW, 0).is_none());
    }

    #[test]
    fn today_and_yesterday() {
        let d = parse("draw a rectangle from yesterday to today", 1.0, NOW, 0).unwrap();
        assert_eq!(d.from_t, Some(civil_to_ms(2026, 12, 12)));
        assert_eq!(d.to_t, Some(civil_to_ms(2026, 12, 14)));
    }

    /// Dubai is UTC+4, and this is the bug the whole timezone argument is
    /// about: "from 9:37 to 10:15" said in Dubai used to be read as UTC and
    /// land four hours from the bars the person was pointing at.
    const DUBAI: i64 = 240;

    #[test]
    fn a_spoken_time_lands_on_the_viewers_clock() {
        // 13 Dec, 11:00 local in Dubai == 07:00 UTC.
        let now = civil_to_ms(2026, 12, 13) + 7 * 3_600_000;
        let d = parse("draw a trend line from 9:37 to 10:15", 101_000.0, now, DUBAI)
            .expect("should parse");
        assert_eq!(d.tool, "trendLine");
        // 09:37 in Dubai is 05:37 UTC, on the same calendar day.
        assert_eq!(d.from_t, Some(civil_to_ms(2026, 12, 13) + 5 * 3_600_000 + 37 * 60_000));
        assert_eq!(d.to_t, Some(civil_to_ms(2026, 12, 13) + 6 * 3_600_000 + 15 * 60_000));
        // And the window is 38 minutes, not 38 minutes a day earlier.
        assert_eq!(d.to_t.unwrap() - d.from_t.unwrap(), 38 * 60_000);
    }

    #[test]
    fn the_same_sentence_in_utc_is_four_hours_away() {
        // Same words, no timezone: the answer moves by exactly the offset.
        // This is the defect, pinned, so it cannot come back unnoticed.
        // Late enough in the day that 09:37 is behind us on both clocks,
        // so neither reading is pushed back to yesterday.
        let now = civil_to_ms(2026, 12, 13) + 11 * 3_600_000;
        let local = parse("draw a trend line from 9:37 to 10:15", 101_000.0, now, DUBAI).unwrap();
        let utc = parse("draw a trend line from 9:37 to 10:15", 101_000.0, now, 0).unwrap();
        assert_eq!(utc.from_t.unwrap() - local.from_t.unwrap(), DUBAI * 60_000);
    }

    #[test]
    fn a_bare_time_after_from_or_to_is_a_time() {
        // "937" is how people type it. It used to parse as nothing at all,
        // so half the range vanished and the drawing was anchored to
        // whatever happened to be on screen.
        let now = civil_to_ms(2026, 12, 13) + 12 * 3_600_000;
        let d = parse("draw a trend line from 937 to 1015", 101_000.0, now, 0).unwrap();
        assert_eq!(d.from_t, Some(civil_to_ms(2026, 12, 13) + 9 * 3_600_000 + 37 * 60_000));
        assert_eq!(d.to_t, Some(civil_to_ms(2026, 12, 13) + 10 * 3_600_000 + 15 * 60_000));
        // Not a price, either: 937 on a $101,000 chart never was one.
        assert_eq!(d.from_price, None);
    }

    #[test]
    fn a_bare_number_on_its_own_is_still_a_price() {
        // The licence is "from"/"to"/"at", not every four-digit number.
        // "at 1015" after a drawing verb is a level someone named.
        let d = parse("draw a horizontal line at 101500", 101_000.0, NOW, 0).unwrap();
        assert_eq!(d.from_price, Some(101_500.0));
        // And a day number stays a day number.
        let d2 = parse("draw a trendline from 13 dec to 14 dec", 101_000.0, NOW, 0).unwrap();
        assert_eq!(d2.from_price, None);
    }

    #[test]
    fn asking_at_the_very_minute_does_not_jump_a_day() {
        // Said at 10:15:30, "to 10:15" is this morning. The old rule sent
        // any time not strictly in the past back twenty-four hours.
        let now = civil_to_ms(2026, 12, 13) + 10 * 3_600_000 + 15 * 60_000 + 30_000;
        let d = parse("draw a trend line from 9:37 to 10:15", 101_000.0, now, 0).unwrap();
        assert_eq!(d.to_t, Some(civil_to_ms(2026, 12, 13) + 10 * 3_600_000 + 15 * 60_000));
    }

    #[test]
    fn a_whole_day_range_is_a_whole_local_day() {
        // "yesterday to today" in Dubai is their midnight, not ours, and it
        // still has to come out a day wide rather than collapsing to zero.
        let now = civil_to_ms(2026, 12, 13) + 7 * 3_600_000;
        let d = parse("draw a rectangle from yesterday to today", 1.0, now, DUBAI).unwrap();
        let local_midnight = civil_to_ms(2026, 12, 13) - DUBAI * 60_000;
        assert_eq!(d.from_t, Some(local_midnight - 86_400_000));
        assert_eq!(d.to_t, Some(local_midnight + 86_400_000));
    }

    /// Nothing a person can type may panic, and no drawing may come back
    /// with a backwards or absurd window.
    ///
    /// Not a curated list: a xorshift generator builds sentences out of the
    /// pieces this parser cares about -- verbs, tool names, times, dates,
    /// prices and junk -- which reaches combinations no one would think to
    /// write down. The parser is pure, so a seed is a complete repro.
    #[test]
    fn fuzz_no_sentence_can_panic_or_invert_a_window() {
        const BITS: [&str; 26] = [
            "draw", "mark", "show", "add", "plot", "put",
            "trend line", "fib", "rectangle", "ray", "gann fan", "line",
            "from", "to", "till", "at", "between", "and",
            "9:37", "1015", "930pm", "12am", "13 dec", "yesterday",
            "101500", "\u{1f600}",
        ];
        let mut x: u64 = 0x2545_F491_4F6C_DD1D;
        let mut rng = move || {
            x ^= x << 13;
            x ^= x >> 7;
            x ^= x << 17;
            x
        };
        for _ in 0..40_000 {
            let n = (rng() % 9) as usize;
            let line: Vec<&str> = (0..n).map(|_| BITS[(rng() % 26) as usize]).collect();
            let line = line.join(" ");
            let tz = [(-720i64), -330, 0, 240, 330, 840][(rng() % 6) as usize];
            let now = 1_797_120_000_000i64 + (rng() % 86_400_000) as i64;
            if let Some(d) = parse(&line, 101_000.0, now, tz) {
                assert!(!d.tool.is_empty(), "{line}");
                if let (Some(a), Some(b)) = (d.from_t, d.to_t) {
                    assert!(b >= a, "window runs backwards: {line:?} -> {a}..{b}");
                    // A sentence made of clock times and recent dates can
                    // never describe a window wider than a couple of years.
                    assert!(b - a < 800 * 86_400_000, "absurd window: {line:?}");
                }
                for t in [d.from_t, d.to_t].into_iter().flatten() {
                    assert!(t > 0, "{line}");
                }
            }
        }
    }

    #[test]
    fn a_date_far_ahead_meant_last_year() {
        // Asking for "dec 30" on 13 Dec is this year; asking in January is not.
        let jan = civil_to_ms(2027, 1, 5);
        let d = parse("draw a ray from 20 dec to 21 dec", 1.0, jan, 0).unwrap();
        assert_eq!(d.from_t, Some(civil_to_ms(2026, 12, 20)));
    }
}
