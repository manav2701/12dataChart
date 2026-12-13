//! A deterministic parser for the things people actually ask a chart to do.
//!
//! This exists because a demo that depends on a third-party API over a
//! conference wifi is a demo that can fail in front of the judges. Every
//! common instruction — switch interval, add an indicator, show the last
//! two hours, open the forecast — is matched here with no network call, in
//! microseconds, and the language model is the *upgrade* rather than the
//! dependency.
//!
//! It is keyword matching, not parsing, and that is deliberate: the input is
//! speech transcribed from a noisy room, in whatever English the speaker
//! has. "brother can you put rsi on the 5 minute" has to work, and so does
//! "5m rsi". Word order carries almost no information in that register, so
//! the parser does not rely on any.

use super::view::{HorizonView, ViewCmd};

/// What the parser made of a line. `reply` is what to say back; `cmd` is
/// what to do, if anything.
pub struct Intent {
    pub cmd: ViewCmd,
    pub reply: String,
    /// How much of the line we actually recognised, 0.0 to 1.0. The chat
    /// layer uses this to decide whether to hand over to the model: a line
    /// where we matched one word out of twenty is a line we did not
    /// understand, whatever we matched.
    pub confidence: f64,
}

/// Normalise for matching: lowercase, and punctuation becomes space so
/// "rsi," and "rsi?" and "(rsi)" all match.
fn norm(s: &str) -> String {
    s.chars()
        .map(|c| if c.is_alphanumeric() || c == '.' { c.to_ascii_lowercase() } else { ' ' })
        .collect()
}

/// True if `hay` contains `needle` as whole words.
fn has(hay: &str, needle: &str) -> bool {
    let padded = format!(" {hay} ");
    padded.contains(&format!(" {needle} "))
}

fn has_any(hay: &str, needles: &[&str]) -> bool {
    needles.iter().any(|n| has(hay, n))
}

/// The number written just before or just after `word`, if there is one.
/// Catches "ema 50", "50 ema" and "ema50" alike.
fn number_near(words: &[&str], i: usize, glued: Option<&str>) -> Option<usize> {
    if let Some(g) = glued {
        if let Ok(n) = g.parse::<usize>() {
            return Some(n);
        }
    }
    for j in [i + 1, i.wrapping_sub(1)] {
        if let Some(w) = words.get(j) {
            if let Ok(n) = w.parse::<usize>() {
                if (1..=500).contains(&n) {
                    return Some(n);
                }
            }
        }
    }
    None
}

/// Interval words to the codes the server understands.
fn interval_of(t: &str, words: &[&str]) -> Option<&'static str> {
    // Spelled-out and shorthand forms, longest first so "15min" is not
    // matched as "5min".
    const DIRECT: [(&str, &str); 24] = [
        ("1day", "1day"), ("daily", "1day"), ("1d", "1day"), ("day", "1day"),
        ("1hour", "1h"), ("hourly", "1h"), ("1h", "1h"), ("60min", "1h"),
        ("15min", "15min"), ("15m", "15min"), ("15", "15min"),
        ("5min", "5min"), ("5m", "5min"),
        ("1min", "1min"), ("1m", "1min"), ("minute", "1min"),
        ("5sec", "5s"), ("5s", "5s"),
        ("1sec", "1s"), ("1s", "1s"), ("second", "1s"),
        ("hour", "1h"), ("min", "1min"), ("tick", "1s"),
    ];
    // A bare number next to a unit word: "5 minute", "15 min", "1 hour".
    for (i, w) in words.iter().enumerate() {
        let unit = match *w {
            "min" | "mins" | "minute" | "minutes" => Some("min"),
            "hour" | "hours" | "hr" | "hrs" => Some("h"),
            "sec" | "secs" | "second" | "seconds" => Some("s"),
            "day" | "days" => Some("d"),
            _ => None,
        };
        let Some(unit) = unit else { continue };
        // Only when it reads as a chart interval, not as a span of history.
        // "the last 5 minutes" is a window; "on the 5 minute" is an
        // interval. The giveaway is a preceding "last", "past" or "for".
        if i > 0 && matches!(words[i - 1], "last" | "past" | "previous" | "recent") {
            continue;
        }
        if i >= 2 && matches!(words[i - 2], "last" | "past" | "previous" | "recent") {
            continue;
        }
        // Digits first, then the word. Spoken aloud it is "fifteen minute",
        // and this line used to try only `parse()`, fail, and fall through
        // to `unwrap_or(1)` -- so "ethereum fifteen minute" quietly became a
        // ONE minute chart. The app's own suggestion chip said exactly that
        // sentence, so the canned demo prompt was wrong too.
        let prev = words.get(i.wrapping_sub(1)).copied().unwrap_or("");
        let n: i64 = prev
            .parse::<i64>()
            .ok()
            .or_else(|| word_number(prev))
            .unwrap_or(1);
        return Some(match unit {
            "s" if n <= 1 => "1s",
            "s" => "5s",
            // Nearest supported timeframe rather than a silent fall back to
            // one minute: "ten minute" is far closer to 5 or 15 than to 1,
            // and being quietly wrong is worse than being approximately
            // right where the user can see it on the axis.
            "min" => match nearest(n, &[(1, "1min"), (5, "5min"), (15, "15min"), (60, "1h")]) {
                v => v,
            },
            "h" if n >= 24 => "1day",
            "h" => "1h",
            _ => "1day",
        });
    }
    for (k, v) in DIRECT {
        if has(t, k) {
            return Some(v);
        }
    }
    None
}

/// "the last two hours" → milliseconds.
fn window_of(words: &[&str]) -> Option<i64> {
    let anchor = words
        .iter()
        .position(|w| matches!(*w, "last" | "past" | "previous" | "recent"))?;
    let mut n: i64 = 1;
    let mut unit: Option<i64> = None;
    for w in words.iter().skip(anchor + 1).take(4) {
        if let Ok(v) = w.parse::<i64>() {
            n = v.clamp(1, 10_000);
            continue;
        }
        if let Some(v) = word_number(w) {
            n = v;
            continue;
        }
        unit = match *w {
            "sec" | "secs" | "second" | "seconds" => Some(1_000),
            "min" | "mins" | "minute" | "minutes" => Some(60_000),
            "hour" | "hours" | "hr" | "hrs" => Some(3_600_000),
            "day" | "days" => Some(86_400_000),
            "week" | "weeks" => Some(7 * 86_400_000),
            _ => None,
        };
        if unit.is_some() {
            break;
        }
    }
    unit.map(|u| n * u)
}

/// Spoken numbers, because speech recognition writes "two hours" not "2".
/// The closest supported timeframe to `n`, ties going to the shorter one.
fn nearest(n: i64, table: &[(i64, &'static str)]) -> &'static str {
    table
        .iter()
        .min_by_key(|(v, _)| ((n - v).abs(), *v))
        .map(|(_, name)| *name)
        .unwrap_or("1min")
}

fn word_number(w: &str) -> Option<i64> {
    Some(match w {
        "one" | "a" | "an" => 1,
        "two" | "couple" => 2,
        "three" => 3,
        "four" => 4,
        "five" => 5,
        "six" => 6,
        "seven" => 7,
        "eight" => 8,
        "nine" => 9,
        "ten" => 10,
        "eleven" => 11,
        "twelve" => 12,
        "thirteen" => 13,
        "fourteen" => 14,
        "fifteen" => 15,
        "sixteen" => 16,
        "seventeen" => 17,
        "eighteen" => 18,
        "nineteen" => 19,
        "fourty" | "forty" => 40,
        "fifty" => 50,
        "ninety" => 90,
        "twenty" => 20,
        "thirty" => 30,
        "sixty" => 60,
        "half" => 0,
        _ => return None,
    })
}

/// A price written in the line: "102000", "102,000" (commas are already
/// spaces by now), "1.05". Returns the largest plausible one, because
/// "show me 5 min and tell me about 102000" has two numbers and only one
/// of them is a price.
fn price_in(words: &[&str], spot: f64) -> Option<f64> {
    let mut best: Option<f64> = None;
    for w in words {
        let Ok(v) = w.parse::<f64>() else { continue };
        if v <= 0.0 || !v.is_finite() {
            continue;
        }
        // Within an order of magnitude of the current price: filters out
        // "5" from "5 min" and "14" from "rsi 14".
        if v > spot * 0.2 && v < spot * 5.0 {
            if best.is_none_or(|b: f64| (v - spot).abs() < (b - spot).abs()) {
                best = Some(v);
            }
        }
    }
    best
}

const SYMBOLS: [(&str, &str); 12] = [
    ("btc", "BTC/USD"), ("bitcoin", "BTC/USD"), ("xbt", "BTC/USD"),
    ("eth", "ETH/USD"), ("ethereum", "ETH/USD"), ("ether", "ETH/USD"),
    ("sol", "SOL/USD"), ("solana", "SOL/USD"),
    ("xrp", "XRP/USD"), ("ripple", "XRP/USD"),
    ("doge", "DOGE/USD"), ("dogecoin", "DOGE/USD"),
];

/// Spoken name -> TradeCanvas chart type, longest phrase first.
///
/// "Show it as a line" is one of the most common things anyone says to a
/// chart and it used to reach a language model, which is absurd for a
/// one-word lookup.
const CHART_TYPES: [(&str, &str); 26] = [
    ("smoothed heikin ashi", "smoothedHeikinAshi"),
    ("heikin ashi", "heikinAshi"), ("heiken ashi", "heikinAshi"), ("heikinashi", "heikinAshi"),
    ("hollow candle", "hollowCandle"), ("point and figure", "pointAndFigure"),
    ("volume candle", "volumeCandles"), ("line break", "lineBreak"),
    ("range bar", "rangeBars"), ("step line", "stepLine"), ("step area", "stepArea"),
    ("hlc area", "hlcArea"), ("hlc bar", "hlcBars"), ("hi lo", "hiLo"),
    ("equivolume", "equivolume"), ("footprint", "footprint"), ("baseline", "baseline"),
    ("candlestick", "candlestick"), ("candle", "candlestick"),
    ("renko", "renko"), ("kagi", "kagi"), ("spline", "spline"),
    ("column", "columns"), ("area", "area"), ("line", "line"), ("bar", "bar"),
];

/// `fibRetracement` -> "fib retracement", for reading back out loud.
fn spoken(tool: &str) -> String {
    let mut out = String::new();
    for (i, c) in tool.chars().enumerate() {
        if c.is_uppercase() && i > 0 {
            out.push(' ');
        }
        out.extend(c.to_lowercase());
    }
    out
}

/// Parse a line. `spot` is the current price of the symbol on screen, used
/// only to tell a price apart from a period length.
/// `tz_min` is the viewer's offset from UTC in minutes, so a spoken clock
/// time lands on the bar they were pointing at rather than on the one the
/// server's own timezone would choose.
pub fn parse(line: &str, spot: f64, tz_min: i64) -> Option<Intent> {
    let t = norm(line);
    let words: Vec<&str> = t.split_whitespace().collect();
    if words.is_empty() {
        return None;
    }
    let mut cmd = ViewCmd::default();
    let mut said: Vec<String> = Vec::new();
    let mut hits = 0usize;

    // --- removal or addition? ------------------------------------------
    // One flag for the whole line. "hide rsi and show macd" gets this
    // wrong, and that is the right trade: it is a phrasing almost nobody
    // uses out loud, and the model handles it when it appears.
    let removing = has_any(
        &t,
        &["remove", "hide", "drop", "off", "clear", "delete", "without", "no"],
    ) && !has_any(&t, &["show", "add", "put", "turn on", "with", "display"]);

    // --- symbol ---------------------------------------------------------
    for (k, v) in SYMBOLS {
        if has(&t, k) {
            cmd.symbol = Some(v.into());
            said.push(v.into());
            hits += 1;
            break;
        }
    }

    // --- interval -------------------------------------------------------
    if let Some(iv) = interval_of(&t, &words) {
        cmd.interval = Some(iv.into());
        said.push(format!("{iv} candles"));
        hits += 1;
    }

    // --- indicators -----------------------------------------------------
    let mut inds: Vec<String> = Vec::new();
    for (i, w) in words.iter().enumerate() {
        let (key, glued) = split_glued(w);
        let spec = match key {
            "rsi" => Some(format!("rsi{}", number_near(&words, i, glued).unwrap_or(14))),
            "macd" => Some("macd12_26_9".to_string()),
            "vwap" => Some("vwap".to_string()),
            "ema" => Some(format!("ema{}", number_near(&words, i, glued).unwrap_or(20))),
            "sma" | "ma" => Some(format!("sma{}", number_near(&words, i, glued).unwrap_or(50))),
            "bollinger" | "bb" | "bands" | "band" | "bollingers" => {
                Some("bb20_2".to_string())
            }
            "atr" => Some(format!("atr{}", number_near(&words, i, glued).unwrap_or(14))),
            _ => None,
        };
        if let Some(s) = spec {
            if !inds.contains(&s) {
                inds.push(s);
            }
        }
    }
    if !inds.is_empty() {
        hits += inds.len();
        let only = has_any(&t, &["only", "just", "nothing but"]);
        if removing {
            said.push(format!("removed {}", inds.join(", ")));
            cmd.remove = Some(inds);
        } else if only {
            said.push(format!("showing only {}", inds.join(", ")));
            cmd.indicators = Some(inds);
        } else {
            said.push(format!("added {}", inds.join(", ")));
            cmd.add = Some(inds);
        }
    } else if removing && has_any(&t, &["indicator", "indicators", "everything", "all"]) {
        cmd.indicators = Some(vec![]);
        said.push("cleared the indicators".into());
        hits += 1;
    }

    // --- window ---------------------------------------------------------
    if let Some(ms) = window_of(&words) {
        cmd.last_ms = Some(ms);
        said.push(format!("last {}", human_ms(ms)));
        hits += 2;
    } else if has_any(&t, &["reset", "live", "now", "latest", "snap back", "default"])
        && !has_any(&t, &["forecast", "predict"])
    {
        cmd.reset = Some(true);
        said.push("back to live".into());
        hits += 1;
    } else if has_any(&t, &["zoom out", "wider", "more history", "zoom"]) {
        cmd.last_ms = Some(6 * 3_600_000);
        said.push("zoomed out".into());
        hits += 1;
    }

    // --- chart type -----------------------------------------------------
    // Only when something asked for a rendering, so "the line is holding"
    // and "volume bars" do not silently redraw the whole chart. Checked
    // before drawings, because "draw it as a line" is a chart type and
    // "draw a line" is a trend line, and the giveaway is the "as".
    let as_a = has_any(&t, &["as a", "as", "switch to", "change to", "make it", "show it", "turn it into", "chart type", "style"]);
    if as_a {
        // People say "bars" and "hollow candles", not "bar" and "hollow
        // candle", and `has` matches whole words.
        if let Some((_, ty)) = CHART_TYPES
            .iter()
            .find(|(n, _)| has(&t, n) || has(&t, &format!("{n}s")))
        {
            cmd.chart_type = Some((*ty).to_string());
            said.push(format!("{ty} chart"));
            hits += 2;
        }
    }

    // --- drawings -------------------------------------------------------
    // Ahead of the horizon block because "draw a projection from X to Y" is
    // a drawing, not a forecast, and both would otherwise claim the line.
    let now_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0);
    if let Some(d) = super::draw::parse(&t, spot, now_ms, tz_min) {
        // The only word the two readings fight over is a bare "line".
        // "show it as a line" is a chart type; "draw a fib from 9pm to 11pm
        // as a line chart" is both, and the first version of this guard
        // threw the drawing away whenever a chart type was named at all.
        let bare_line = d.tool == "trendLine"
            && !has_any(&t, &["trendline", "trend line"]);
        if !(cmd.chart_type.is_some() && bare_line) {
            said.push(format!("drew a {}", spoken(&d.tool)));
            // Worth three: a tool name plus a verb is an unambiguous
            // request, and without this the confidence floor sends it to
            // the model -- the trip to a rate limit this avoids.
            hits += 3;
            cmd.draw = Some(vec![d]);
        }
    }

    // --- replay ---------------------------------------------------------
    // Before horizon, because "replay the forecast" is a request to open
    // replay and horizon would otherwise claim the sentence.
    if has_any(&t, &["replay", "rewind", "play back", "playback", "step through"]) {
        cmd.panel = Some("replay".into());
        said.push("opened replay".into());
        hits += 2;
    }

    // --- horizon --------------------------------------------------------
    let wants_horizon = has_any(
        &t,
        &["forecast", "forecasts", "predict", "prediction", "horizon", "cloud", "projection", "scenario"],
    );
    let what_if = has_any(&t, &["if", "reaches", "hits", "touches", "breaks", "what if"]);
    if wants_horizon || what_if {
        let mut h = HorizonView { on: Some(!removing), ..Default::default() };
        if let Some(p) = price_in(&words, spot) {
            if p >= spot {
                h.touches_above = Some(p);
            } else {
                h.touches_below = Some(p);
            }
            said.push(format!("conditioned on reaching {p}"));
            hits += 2;
        } else if what_if && !wants_horizon {
            // "what if" with no number is not a chart command.
            return None;
        }
        if removing {
            said.push("forecast off".into());
        } else if h.touches_above.is_none() && h.touches_below.is_none() {
            h.clear_condition = Some(true);
            said.push("forecast on".into());
        }
        hits += 1;
        cmd.horizon = Some(h);
        // The forecast lives in a panel on the terminal; asking for it
        // should bring that panel up rather than change a cone nobody can
        // see.
        if cmd.panel.is_none() {
            cmd.panel = Some("horizon".into());
        }
    }

    if cmd.is_empty() {
        return None;
    }
    cmd.sanitise();

    let confidence = confidence_of(&words, hits);
    Some(Intent { cmd, reply: capitalise(&said.join(", ")), confidence })
}

/// How much of the line we actually accounted for.
///
/// The first version of this divided matches by total words, which scored
/// "show me the 5 minute chart with RSI" at 0.50 and sent a perfectly clear
/// instruction to the language model. The words that sank it — show, me,
/// the, chart, with — carry no information; a request is mostly politeness
/// and filler, and in speech it is nearly all of it.
///
/// So the denominator is matched concepts plus *unrecognised content
/// words*. A terse command has none and scores 1.0. A long question with
/// one keyword buried in it has a dozen and scores near zero, which is
/// exactly when the model should take over.
fn confidence_of(words: &[&str], hits: usize) -> f64 {
    if hits == 0 {
        return 0.0;
    }
    let leftover = words
        .iter()
        .filter(|w| !is_filler(w) && !is_vocabulary(w))
        .count();
    (hits as f64 / (hits + leftover) as f64).clamp(0.0, 1.0)
}

/// Words that carry no instruction: politeness, pronouns, articles, and the
/// handful of ways people address a machine out loud.
fn is_filler(w: &str) -> bool {
    matches!(
        w,
        "show" | "me" | "the" | "a" | "an" | "please" | "pls" | "plz" | "can" | "could"
            | "would" | "will" | "you" | "u" | "i" | "want" | "wanna" | "need" | "see"
            | "look" | "give" | "gimme" | "get" | "put" | "set" | "make" | "do" | "it"
            | "its" | "this" | "that" | "these" | "those" | "there" | "here" | "for"
            | "of" | "to" | "and" | "with" | "on" | "in" | "at" | "up" | "my" | "we"
            | "us" | "lets" | "let" | "chart" | "charts" | "graph" | "view" | "screen"
            | "hey" | "hi" | "hello" | "yo" | "ok" | "okay" | "bro" | "brother" | "man"
            | "sir" | "mate" | "dude" | "now" | "just" | "also" | "too" | "some" | "go"
            | "candle" | "candles" | "bar" | "bars" | "timeframe" | "interval" | "please"
            // chart types
            | "candlestick" | "heikin" | "heiken" | "ashi" | "renko" | "kagi" | "spline"
            | "hollow" | "baseline" | "equivolume" | "footprint" | "area" | "column"
            | "columns" | "step" | "break" | "hlc" | "lo" | "hi" | "dots" | "point"
            | "figure" | "as" | "style" | "type"
            | "back" | "add" | "turn" | "switch" | "change" | "bring" | "pull" | "open"
            | "display" | "draw" | "plz" | "thanks" | "thank" | "is" | "are" | "be"
            | "please." | "what" | "whats" | "s"
    )
}

/// Every word the parser knows how to act on. Numbers count: they are
/// always an argument to something we matched.
fn is_vocabulary(w: &str) -> bool {
    if w.parse::<f64>().is_ok() {
        return true;
    }
    // Digits can be on either side: "rsi14" and "5min" are both one token
    // carrying one concept, and the second form is how people type an
    // interval.
    let (key, _) = split_glued(w);
    let key = key.trim_start_matches(|c: char| c.is_ascii_digit() || c == '.');
    let key = if key.is_empty() {
        w.trim_start_matches(|c: char| c.is_ascii_digit() || c == '.')
    } else {
        key
    };
    if SYMBOLS.iter().any(|(k, _)| *k == key) {
        return true;
    }
    matches!(
        key,
        // indicators
        "rsi" | "macd" | "vwap" | "ema" | "sma" | "ma" | "atr" | "bollinger" | "bollingers"
            | "bb" | "bands" | "band" | "indicator" | "indicators"
            // intervals and units
            | "min" | "mins" | "minute" | "minutes" | "hour" | "hours" | "hr" | "hrs"
            | "sec" | "secs" | "second" | "seconds" | "day" | "days" | "week" | "weeks"
            | "daily" | "hourly" | "tick" | "m" | "h" | "d"
            // windows and navigation
            | "last" | "past" | "previous" | "recent" | "zoom" | "out" | "wider"
            | "history" | "reset" | "live" | "latest" | "default" | "everything" | "all"
            // horizon
            | "forecast" | "forecasts" | "predict" | "prediction" | "horizon" | "cloud"
            | "projection" | "scenario" | "if" | "reaches" | "hits" | "touches" | "breaks"
            // removal and scoping
            | "remove" | "hide" | "drop" | "off" | "clear" | "delete" | "without" | "no"
            | "only" | "nothing" | "but" | "else"
            // drawing tools. Without these a perfectly clear "draw a
            // trendline from yesterday to today" scored 0.43 and was sent
            // to the model, which then rate-limited and answered nothing.
            | "fib" | "fibonacci" | "retracement" | "retracemnt" | "extension"
            | "trendline" | "trend" | "line" | "lines" | "ray" | "rectangle" | "box"
            | "channel" | "parallel" | "regression" | "ellipse" | "circle"
            | "triangle" | "arrow" | "callout" | "measure" | "pitchfork"
            | "replay" | "rewind" | "playback"
            | "gann" | "fan" | "horizontal" | "vertical" | "position"
            | "long" | "short" | "risk" | "reward" | "head" | "shoulders"
            | "range" | "mark" | "place" | "plot" | "draw" | "drawing"
            // dates, for the window a drawing spans
            | "from" | "between" | "until" | "till" | "through" | "since"
            | "today" | "yesterday" | "tonight" | "night" | "morning" | "evening"
            | "th" | "st" | "nd" | "rd"
            | "january" | "jan" | "february" | "feb" | "march" | "mar"
            | "april" | "apr" | "may" | "june" | "jun" | "july" | "jul"
            | "august" | "aug" | "september" | "sep" | "october" | "oct"
            | "november" | "nov" | "december" | "dec"
    ) || word_number(w).is_some()
        // "9pm", "930pm", "21:30" are as much a value as "15min" is.
        || super::draw::time_at(w).is_some()
        // "13th", "14th": an ordinal is a number wearing a suffix.
        || (w.len() > 2
            && matches!(&w[w.len() - 2..], "th" | "st" | "nd" | "rd")
            && w[..w.len() - 2].parse::<u32>().is_ok())
}

/// "rsi14" → ("rsi", Some("14")).
fn split_glued(w: &str) -> (&str, Option<&str>) {
    let cut = w.find(|c: char| c.is_ascii_digit());
    match cut {
        Some(i) if i > 0 => (&w[..i], Some(&w[i..])),
        _ => (w, None),
    }
}

pub fn human_ms(ms: i64) -> String {
    let s = ms / 1000;
    if s < 90 {
        format!("{s} seconds")
    } else if s < 5_400 {
        format!("{} minutes", s / 60)
    } else if s < 172_800 {
        format!("{} hours", s / 3_600)
    } else {
        format!("{} days", s / 86_400)
    }
}

fn capitalise(s: &str) -> String {
    let mut c = s.chars();
    match c.next() {
        Some(f) => f.to_uppercase().collect::<String>() + c.as_str(),
        None => String::new(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// "Show it as a line" is a one-word lookup and must never reach a
    /// model. The "as" is also what keeps it apart from a trend line.
    #[test]
    fn chart_types_are_a_lookup_not_a_model_call() {
        for (line, want) in [
            ("make it a line chart", "line"),
            ("switch to heikin ashi", "heikinAshi"),
            ("show it as bars", "bar"),
            ("change to renko", "renko"),
            ("switch to hollow candles", "hollowCandle"),
            ("make it an area chart", "area"),
        ] {
            let i = parse(line, 101_000.0, 0).unwrap_or_else(|| panic!("no parse: {line}"));
            assert_eq!(i.cmd.chart_type.as_deref(), Some(want), "{line}");
            assert!(i.confidence >= 0.55, "{line} scored {:.2}", i.confidence);
        }
    }

    /// "draw a line" is a drawing; "show it as a line" is a chart type.
    /// They share a word and must not share a meaning.
    #[test]
    fn a_drawn_line_and_a_line_chart_stay_apart() {
        let drawn = parse("draw a line from 9pm to 10pm", 101_000.0, 0).unwrap();
        assert!(drawn.cmd.draw.is_some(), "should be a drawing");
        assert_eq!(drawn.cmd.chart_type, None, "must not redraw the whole chart");

        let typed = parse("show it as a line", 101_000.0, 0).unwrap();
        assert_eq!(typed.cmd.chart_type.as_deref(), Some("line"));
        assert!(typed.cmd.draw.is_none(), "must not draw anything");

        // And one sentence can legitimately ask for both.
        let both = parse(
            "ethereum fifteen minute as a line with bollinger, and draw a fib from 9pm to 11pm",
            101_000.0,
            0,
        ).unwrap();
        assert_eq!(both.cmd.chart_type.as_deref(), Some("line"));
        assert_eq!(both.cmd.interval.as_deref(), Some("15min"));
        assert_eq!(
            both.cmd.draw.as_ref().map(|d| d[0].tool.as_str()),
            Some("fibRetracement"),
        );
    }

    /// Speech gives you words, not digits, and the app's own suggestion
    /// chip says "ethereum fifteen minute". That used to come back as a
    /// ONE minute chart -- confidently, with no sign anything was wrong.
    #[test]
    fn spoken_numbers_pick_the_right_timeframe() {
        for (line, want) in [
            ("ethereum fifteen minute", "15min"),
            ("ethereum fifteen minutes", "15min"),
            ("show me five minute candles", "5min"),
            ("bitcoin one hour", "1h"),
            ("ethereum 15 minute", "15min"),
            ("sixty minute chart", "1h"),
            // Not a supported timeframe: round to the nearest, do not
            // silently collapse to one minute.
            ("ten minute candles", "5min"),
            ("thirty minute bars", "15min"),
        ] {
            let i = parse(line, 101_000.0, 0).unwrap_or_else(|| panic!("no parse: {line}"));
            assert_eq!(i.cmd.interval.as_deref(), Some(want), "{line}");
            assert!(i.confidence >= 0.55, "{line} scored {:.2}", i.confidence);
        }
    }

    /// The sentence a user actually typed at the deployed terminal, typo and
    /// all. It used to score 0.43, fall through to the model, and come back
    /// as a rate-limit error. Drawing is the most mechanical request there
    /// is; it must never need a model.
    #[test]
    fn a_drawing_request_does_not_need_the_model() {
        for line in [
            "can you draw me fib retracemtn from 13th dec to14th dec",
            "can you draw lines from 9pm last night to 930pm",
            "draw a trendline from yesterday to today",
            "draw a horizontal line at 101500",
            "mark a rectangle from 12 dec to 13 dec",
            "draw fib",
        ] {
            let i = parse(line, 101_000.0, 0).unwrap_or_else(|| panic!("no parse: {line}"));
            assert!(i.cmd.draw.is_some(), "no drawing: {line}");
            assert!(
                i.confidence >= 0.55,
                "{line} scored {:.2}, which sends it to the model",
                i.confidence,
            );
        }
    }

    const SPOT: f64 = 101_000.0;

    fn p(s: &str) -> Intent {
        parse(s, SPOT, 0).unwrap_or_else(|| panic!("no intent parsed from {s:?}"))
    }

    #[test]
    fn plain_requests_work() {
        let i = p("show me the 5 minute chart");
        assert_eq!(i.cmd.interval.as_deref(), Some("5min"));

        let i = p("rsi");
        assert_eq!(i.cmd.add, Some(vec!["rsi14".into()]));

        let i = p("1min with rsi and macd");
        assert_eq!(i.cmd.interval.as_deref(), Some("1min"));
        assert_eq!(i.cmd.add, Some(vec!["rsi14".into(), "macd12_26_9".into()]));
    }

    /// The register this actually has to survive: a noisy room, a phone
    /// mic, and whatever English the speaker has.
    #[test]
    fn broken_english_works() {
        let i = p("brother can you put rsi on the 5 minute please");
        assert_eq!(i.cmd.interval.as_deref(), Some("5min"));
        assert_eq!(i.cmd.add, Some(vec!["rsi14".into()]));

        let i = p("bitcoin one minute");
        assert_eq!(i.cmd.symbol.as_deref(), Some("BTC/USD"));
        assert_eq!(i.cmd.interval.as_deref(), Some("1min"));

        let i = p("gimme eth 15 min macd");
        assert_eq!(i.cmd.symbol.as_deref(), Some("ETH/USD"));
        assert_eq!(i.cmd.interval.as_deref(), Some("15min"));
        assert_eq!(i.cmd.add, Some(vec!["macd12_26_9".into()]));
    }

    #[test]
    fn periods_are_picked_up_however_they_are_written() {
        assert_eq!(p("ema 50").cmd.add, Some(vec!["ema50".into()]));
        assert_eq!(p("ema50").cmd.add, Some(vec!["ema50".into()]));
        assert_eq!(p("50 ema").cmd.add, Some(vec!["ema50".into()]));
        assert_eq!(p("rsi 21").cmd.add, Some(vec!["rsi21".into()]));
        // No number means the conventional default, not a parse failure.
        assert_eq!(p("add bollinger").cmd.add, Some(vec!["bb20_2".into()]));
    }

    /// The distinction that matters most and is easiest to get wrong: "the
    /// last 5 minutes" is a span of history, "the 5 minute" is a candle
    /// size, and they are the same three words.
    #[test]
    fn a_window_is_not_an_interval() {
        let i = p("show me the last 5 minutes");
        assert_eq!(i.cmd.last_ms, Some(300_000));
        assert_eq!(i.cmd.interval, None);

        let i = p("show me the 5 minute");
        assert_eq!(i.cmd.interval.as_deref(), Some("5min"));
        assert_eq!(i.cmd.last_ms, None);

        // And both at once still resolves correctly.
        let i = p("the last two hours on the 1 minute");
        assert_eq!(i.cmd.last_ms, Some(7_200_000));
        assert_eq!(i.cmd.interval.as_deref(), Some("1min"));
    }

    #[test]
    fn spoken_numbers_parse() {
        assert_eq!(p("last two hours").cmd.last_ms, Some(7_200_000));
        assert_eq!(p("past thirty minutes").cmd.last_ms, Some(1_800_000));
        assert_eq!(p("the last three days").cmd.last_ms, Some(3 * 86_400_000));
    }

    #[test]
    fn removal_is_distinguished_from_addition() {
        let i = p("remove rsi");
        assert_eq!(i.cmd.remove, Some(vec!["rsi14".into()]));
        assert_eq!(i.cmd.add, None);

        let i = p("hide the macd");
        assert_eq!(i.cmd.remove, Some(vec!["macd12_26_9".into()]));

        let i = p("clear all indicators");
        assert_eq!(i.cmd.indicators, Some(vec![]));

        let i = p("just rsi nothing else");
        assert_eq!(i.cmd.indicators, Some(vec!["rsi14".into()]));
    }

    #[test]
    fn forecasts_and_scenarios() {
        let i = p("show me the forecast");
        assert_eq!(i.cmd.horizon.as_ref().unwrap().on, Some(true));

        let i = p("what if bitcoin hits 103000");
        let h = i.cmd.horizon.unwrap();
        assert_eq!(h.touches_above, Some(103_000.0));

        let i = p("what if it drops to 99000");
        assert_eq!(i.cmd.horizon.unwrap().touches_below, Some(99_000.0));

        // "rsi 14" must not be read as a price.
        let i = p("forecast with rsi 14");
        let h = i.cmd.horizon.unwrap();
        assert_eq!(h.touches_above, None);
        assert_eq!(h.touches_below, None);
    }

    #[test]
    fn things_that_are_not_commands_are_refused() {
        assert!(parse("", SPOT, 0).is_none());
        assert!(parse("hello", SPOT, 0).is_none());
        assert!(parse("what do you think about the market", SPOT, 0).is_none());
        assert!(parse("why did it drop", SPOT, 0).is_none());
        // "what if" with nothing to condition on is a question, not a view.
        assert!(parse("what if i am wrong", SPOT, 0).is_none());
    }

    /// A long question that happens to contain one keyword should score
    /// low, so the chat layer sends it to the model instead of answering
    /// from a keyword match.
    /// The regression that sent "show me the 5 minute chart with RSI" to
    /// the language model: politeness and filler were counted against the
    /// match, and a perfectly clear instruction scored 0.50.
    #[test]
    fn politeness_does_not_lower_confidence() {
        for line in [
            "show me the 5 minute chart with rsi",
            "brother can you put rsi on the 5 minute please",
            "remove all the indicators",
            "go back to live",
            "hey could you give me the last two hours",
        ] {
            let i = p(line);
            assert!(i.confidence >= 0.55, "{line:?} scored {}", i.confidence);
        }
    }

    #[test]
    fn confidence_tracks_how_much_was_understood() {
        let terse = p("5min rsi");
        let buried = p(
            "i was wondering whether you could possibly explain to me in some \
             detail what the rsi is actually telling us right now about this",
        );
        assert!(terse.confidence > 0.9, "terse: {}", terse.confidence);
        assert!(buried.confidence < 0.3, "buried: {}", buried.confidence);
    }
}
