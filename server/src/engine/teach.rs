//! Understanding someone who does not know the words.
//!
//! "Is it overbought?" is a question about the RSI. "Where might it bounce
//! back to?" is a Fibonacci retracement. "The level it keeps hitting" is a
//! horizontal line. None of those sentences contain the name of the thing
//! the person wants, so every parser in this codebase returns nothing and
//! the question goes to a language model that may or may not guess well.
//!
//! This module guesses, in about the same microsecond budget as the rest,
//! and then — this is the part that matters — it does not act. It says
//! what it thinks they mean, says in one plain sentence what that thing
//! is, and asks. A novice who is shown a Fibonacci retracement they did
//! not ask for has learnt nothing and cannot tell whether it is what they
//! wanted. A novice who is asked "that would be a Fibonacci retracement,
//! which marks the levels a pullback often stops at — shall I draw it?"
//! can say yes, and now knows a word.
//!
//! Two rules keep it from becoming annoying:
//!
//! 1. It only runs when the ordinary parser found nothing. Anyone who
//!    says "add RSI" gets the RSI, not a question about it.
//! 2. One offer at a time, never a menu. A list of six things they have
//!    never heard of is worse than no answer.

use super::draw::Draw;
use super::view::ViewCmd;

/// What we would do if they say yes.
#[derive(Clone, Debug)]
enum Does {
    /// Add an indicator by its id.
    Indicator(&'static str),
    /// Draw a tool, with the chart choosing the anchors.
    Draw(&'static str),
    /// Open the forecast, which lives on its own page.
    Forecast,
}

struct Concept {
    /// How someone who does not know the name might put it. Matched as
    /// substrings, longest first, so "moving average" beats "average".
    cues: &'static [&'static str],
    /// What it is called, in the words we will say back to them.
    name: &'static str,
    /// One sentence. No jargon that needs its own sentence to explain, no
    /// numbers they cannot act on, and no hedging.
    what: &'static str,
    does: Does,
}

const CONCEPTS: &[Concept] = &[
    // --- momentum and strength -----------------------------------------
    Concept {
        cues: &[
            "overbought", "over bought", "oversold", "over sold",
            "run too far", "run too fast", "gone too far", "too far too fast",
            "running out of steam", "out of steam", "losing steam",
            "is it exhausted", "exhausted", "overdone", "overextended",
            "over extended", "is it stretched", "how strong is this move",
            "how strong is the move", "strength of the move",
        ],
        name: "RSI",
        what: "it scores how hard a move has run on a scale of 0 to 100, \
and traders usually call above 70 overbought and below 30 oversold",
        does: Does::Indicator("rsi14"),
    },
    Concept {
        cues: &[
            "when does the trend flip", "when the trend flips",
            "trend change signal", "crossover", "cross over",
            "two lines crossing", "lines crossing", "momentum shift",
            "is momentum turning", "momentum turning",
        ],
        name: "MACD",
        what: "it puts two speed-of-change lines on top of each other, and \
where they cross is the usual hint that a trend is turning",
        does: Does::Indicator("macd12_26_9"),
    },
    // --- volatility ------------------------------------------------------
    Concept {
        cues: &[
            "how far from normal", "far from normal", "unusually high",
            "unusually low", "squeeze", "getting quiet", "gone quiet",
            "bands around", "band around the price", "envelope around",
            "how wild", "is it calm",
        ],
        name: "Bollinger Bands",
        what: "two lines that sit a set distance either side of the average, \
so price touching the outside means the move is unusually big for this market",
        does: Does::Indicator("bb20_2"),
    },
    Concept {
        cues: &[
            "how much does it move", "how much it moves", "how volatile",
            "typical move", "typical range", "average move", "how jumpy",
            "how big are the swings", "size of the swings",
        ],
        name: "ATR",
        what: "the size of a typical bar, so you can tell whether today's \
move is large or ordinary for this market",
        does: Does::Indicator("atr14"),
    },
    // --- averages --------------------------------------------------------
    Concept {
        cues: &[
            "smooth line through", "smooth out the noise", "smooth the noise",
            "line through the middle", "through the middle of the price",
            "average line", "the average price line", "general direction line",
            "what is the general direction", "general direction",
        ],
        name: "a moving average",
        what: "a line through the middle of the price that hides the \
jitter, so the direction underneath is easier to see",
        does: Does::Indicator("ema20"),
    },
    Concept {
        cues: &[
            "what did people actually pay", "what people actually paid",
            "average price people paid", "price people paid",
            "fair value", "fair price", "where most of the trading",
            "where most trading happened", "most volume traded",
            "volume weighted",
        ],
        name: "VWAP",
        what: "the average price weighted by how much was traded at it, so \
it shows where the money actually changed hands rather than where the \
price merely passed through",
        does: Does::Indicator("vwap"),
    },
    // --- drawings --------------------------------------------------------
    Concept {
        cues: &[
            "how far back might it", "how far back could it",
            "where might it bounce", "where would it bounce",
            "where could it pull back to", "pull back to", "pullback levels",
            "how deep is the pullback", "retrace", "golden ratio",
            "fibonacci sequence", "fibonacci numbers",
            "levels on the way down", "levels on the way back",
        ],
        name: "a Fibonacci retracement",
        what: "it measures one big move and marks the levels a pullback \
often stops at on the way back — the 38, 50 and 62 percent marks",
        does: Does::Draw("fibRetracement"),
    },
    Concept {
        cues: &[
            "how far could it go", "how far can it go", "how high could it go",
            "how low could it go", "where could it reach", "price target",
            "target levels", "upside target", "take profit level",
        ],
        name: "a Fibonacci extension",
        what: "it takes a move that already happened and projects the \
levels the next leg often reaches",
        does: Does::Draw("fibExtension"),
    },
    Concept {
        cues: &[
            "connect the highs", "connect the tops", "line along the highs",
            "line along the tops", "connect the lows", "connect the bottoms",
            "line along the lows", "line along the bottoms",
            "the slope of this", "show me the slope", "direction of the move",
            "is it trending up", "is it trending down",
        ],
        name: "a trend line",
        what: "a straight line touching the highs or the lows, so you can \
see the angle a move is holding and notice when it breaks",
        does: Does::Draw("trendLine"),
    },
    Concept {
        cues: &[
            "keeps bouncing off", "keeps hitting", "keeps stopping at",
            "keeps turning around at", "keeps failing at", "cannot get past",
            "can't get past", "the floor", "the ceiling",
            "the level it respects", "that level", "key level", "price floor",
            "price ceiling", "support", "resistance",
        ],
        name: "a horizontal line",
        what: "a flat line at one price, marking a level the market has \
turned at before and may turn at again",
        does: Does::Draw("horizontalLine"),
    },
    Concept {
        cues: &[
            "moving between two lines", "between two lines",
            "moving in a band", "sloping channel", "the channel",
            "walking up between", "walking down between",
        ],
        name: "a parallel channel",
        what: "two parallel lines around a sloping move, so you can see \
where in its own range the price currently sits",
        does: Does::Draw("parallelChannel"),
    },
    Concept {
        cues: &[
            "price range", "the range it is in", "range it has been in",
            "mark the zone", "the zone", "highlight the area",
            "box around", "mark that area", "shade the area",
        ],
        name: "a rectangle",
        what: "a box over a stretch of chart, marking the band of prices \
it has stayed inside",
        does: Does::Draw("rectangle"),
    },
    Concept {
        cues: &[
            "if i bought here", "if i buy here", "if i bought now",
            "risk reward", "risk and reward", "where would my stop",
            "stop and target", "entry stop target", "how much could i lose",
        ],
        name: "a long position tool",
        what: "it draws your entry, your stop and your target together and \
shows what you would risk against what you would make",
        does: Does::Draw("longPosition"),
    },
    Concept {
        cues: &[
            "does this look like before", "looks like it did before",
            "happened before", "same shape as", "repeat of",
            "bars pattern", "bar pattern", "pattern from",
            "compare this shape", "same pattern",
        ],
        name: "a bars pattern",
        what: "it copies a stretch of past price and lays it over now, so \
you can see whether the shape really is repeating",
        does: Does::Draw("barsPattern"),
    },
    // --- the forecast ----------------------------------------------------
    Concept {
        cues: &[
            "where is it going", "where is this going", "where is it headed",
            "what happens next", "what will it do", "what is it going to do",
            "predict", "prediction", "forecast", "projection", "project it",
            "next few hours", "rest of the day",
        ],
        name: "the forecast",
        what: "it runs the recent behaviour forward and shows a cone of \
where price has tended to end up from situations like this one — a range \
of outcomes, not a single number",
        does: Does::Forecast,
    },
];

/// What we think they meant, and what we would do about it.
#[derive(Debug, Clone, serde::Serialize)]
pub struct Offer {
    /// The whole thing to say: the guess, the explanation, the question.
    pub reply: String,
    /// Short label for a button: "Add the RSI".
    pub label: String,
    /// Applied if they say yes. `None` for the forecast, which is a page
    /// rather than a change to this chart.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cmd: Option<ViewCmd>,
    /// Where to send them instead, if anywhere.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub goto: Option<&'static str>,
}

/// Did they ask what something is, rather than for it?
fn wondering(line: &str) -> bool {
    [
        "what is ", "what's ", "whats ", "what are ", "explain", "how does ",
        "how do ", "what does ", "tell me about", "i don't know what",
        "i dont know what", "never heard", "what do you mean by",
    ]
    .iter()
    .any(|q| line.contains(q))
}

/// The guess. `None` means we have nothing useful to offer, which is the
/// honest answer far more often than a lexicon this size would like.
pub fn suggest(line: &str) -> Option<Offer> {
    let t = line.to_lowercase();

    // Longest cue wins, so "moving average" is not beaten by "average"
    // appearing inside it, and a specific phrase beats a vague one.
    let mut best: Option<(usize, &Concept)> = None;
    for c in CONCEPTS {
        for cue in c.cues {
            if t.contains(cue) && best.map_or(true, |(n, _)| cue.len() > n) {
                best = Some((cue.len(), c));
            }
        }
    }
    let (_, c) = best?;

    let asked_what = wondering(&t);
    let (cmd, goto, label, offer_line) = match c.does {
        Does::Indicator(id) => (
            Some(ViewCmd { add: Some(vec![id.to_string()]), ..Default::default() }),
            None,
            format!("Add {}", c.name),
            format!("Shall I add it?"),
        ),
        Does::Draw(tool) => (
            Some(ViewCmd {
                draw: Some(vec![Draw { tool: tool.to_string(), ..Default::default() }]),
                ..Default::default()
            }),
            None,
            format!("Draw {}", c.name),
            format!("Shall I draw it?"),
        ),
        Does::Forecast => (
            None,
            Some("/horizon"),
            "Open the forecast".to_string(),
            "Want me to open it?".to_string(),
        ),
    };

    let opening = if asked_what {
        format!("{} —", c.name)
    } else {
        format!("That sounds like {} —", c.name)
    };

    Some(Offer {
        reply: format!("{opening} {}. {offer_line}", c.what),
        label,
        cmd,
        goto,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The sentences a novice actually types. Each one has to land on the
    /// right thing, and the test names the thing so a failure says which.
    #[test]
    fn novice_words_reach_the_right_tool() {
        for (line, want) in [
            ("is bitcoin overbought right now", "RSI"),
            ("has this run out of steam", "RSI"),
            ("how volatile is this", "ATR"),
            ("what did people actually pay for this", "VWAP"),
            ("where might it bounce back to", "Fibonacci retracement"),
            ("how far could it go from here", "Fibonacci extension"),
            ("can you connect the highs", "trend line"),
            ("there is a level it keeps bouncing off", "horizontal line"),
            ("it keeps moving between two lines", "parallel channel"),
            ("mark the price range for me", "rectangle"),
            ("if i bought here what would i risk", "long position"),
            ("does this look like before", "bars pattern"),
            ("where is it going next", "forecast"),
            ("can you smooth out the noise", "moving average"),
        ] {
            let o = suggest(line).unwrap_or_else(|| panic!("no offer for: {line}"));
            assert!(o.reply.contains(want), "{line}\n  got: {}", o.reply);
        }
    }

    /// It offers; it never acts. Every reply has to end in a question.
    #[test]
    fn it_always_asks_rather_than_assuming() {
        for line in ["is it overbought", "where might it bounce back to", "where is it going"] {
            let o = suggest(line).unwrap();
            assert!(o.reply.trim_end().ends_with('?'), "{line}: {}", o.reply);
        }
    }

    /// "What is RSI" is a question about a word, not a vague description,
    /// and the answer should not open by telling them what they sound like.
    #[test]
    fn asking_what_something_is_gets_a_straight_answer() {
        let o = suggest("what is overbought").unwrap();
        assert!(!o.reply.contains("sounds like"), "{}", o.reply);
        assert!(o.reply.starts_with("RSI —"), "{}", o.reply);
    }

    /// Ordinary requests must fall through untouched: those already parse,
    /// and a question in reply to "add rsi" would be maddening.
    #[test]
    fn a_clear_request_is_not_second_guessed() {
        for line in [
            "add rsi", "ethereum fifteen minute", "draw a fib from 9pm to 11pm",
            "switch to heikin ashi", "hello", "what is happening right now",
        ] {
            assert!(suggest(line).is_none(), "should not have offered on: {line}");
        }
    }

    /// The longest cue wins, so a specific phrase beats a vague one that
    /// happens to be inside the same sentence.
    #[test]
    fn the_more_specific_reading_wins() {
        // "the channel" and "between two lines" both match; either is the
        // channel, so the point is that it does not land on something else.
        let o = suggest("it has been moving in a band between two lines").unwrap();
        assert!(o.reply.contains("parallel channel"), "{}", o.reply);
    }
}
