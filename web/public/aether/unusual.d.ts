/**
 * How unusual is this bar?
 *
 * The second most-requested thing we found in the research (169 points)
 * was relative volume: not "volume was 4.2 million", which means nothing
 * on its own, but "volume is four times what this hour normally sees".
 * Every desk tool has some version of it and most charting products make
 * you write a script.
 *
 * Two departures from the usual RVOL, both deliberate.
 *
 * FIRST: it is not about volume. Twelve Data returns no volume for
 * crypto on any plan, and every symbol here is crypto -- our bars carry
 * v: 0.0 and always will. Building the headline feature on a field that
 * is structurally empty would have been a demo that works on a slide and
 * not on the data. So the same question is asked of the fields we
 * actually have: how big is this bar's range, and how big is its move,
 * measured against what is normal. Volume is still reported when a feed
 * provides it, and says so plainly when it does not.
 *
 * SECOND, and this is the part that matters: the comparison is against
 * THE SAME TIME OF DAY, not against a trailing average.
 *
 * A trailing window is the easy implementation and it is wrong in a way
 * that is hard to see. Markets have a shape to the day -- the open is
 * violent, the middle is quiet, the close is busy again. Crypto has no
 * bell, but it has the same effect from Asia, Europe and US desks waking
 * up in turn. Compare 03:00 against a trailing twelve hours and every
 * quiet overnight bar looks suspiciously calm while every ordinary
 * morning bar looks like an event. The reading is then loudest exactly
 * when it is least informative.
 *
 * So the comparison set for 10:14 is every other 10:14 we hold. That is
 * what makes "unusual" mean unusual, rather than "later in the day".
 *
 * When there is not enough history for that -- a fresh symbol, or a
 * daily chart where every bar is the same slot -- it falls back to a
 * trailing window and SAYS SO. A statistic that silently changes what it
 * measures is worse than one that admits it is guessing.
 *
 * No DOM here, no canvas, no framework. Core layer.
 */
import type { Series } from './series';
/** Below this many comparable bars, same-slot is not worth trusting. */
export declare const MIN_SAMPLES = 8;
/** How far back to gather same-slot history. */
export declare const LOOKBACK_DAYS = 60;
/** Trailing window when same-slot cannot be used. */
export declare const TRAILING_BARS = 120;
export type Basis = 'slot' | 'trailing' | 'none';
export interface Reading {
    key: 'range' | 'move' | 'volume';
    label: string;
    /** The bar's own value, in price units (or shares, for volume). */
    value: number;
    /** 0-100: the share of comparable bars this one exceeds. */
    pct: number | null;
    /** How many times the typical value this is. Null when typical is 0. */
    ratio: number | null;
    /** The middle of the comparison set, for context. */
    typical: number;
    /** How many bars it was compared against. */
    n: number;
    basis: Basis;
    /** Set when the field is structurally absent, e.g. crypto volume. */
    absent?: boolean;
}
/**
 * Indices to compare bar `i` against.
 *
 * Same slot of day first; a trailing window if that is too thin.
 * Returned rather than the values themselves so the caller can measure
 * whichever field it likes over one selection.
 */
export declare function comparisonSet(s: Series, i: number, tfMs: number): {
    idx: number[];
    basis: Basis;
};
/** Share of `vals` strictly below `v`, as 0-100. */
export declare function percentileOf(vals: number[], v: number): number;
export declare function medianOf(vals: number[]): number;
/**
 * Read bar `i` against its comparable history.
 *
 * `range` is high minus low: how much ground the bar covered, which is
 * the honest measure of activity when there is no volume to read.
 * `move` is close minus open in absolute terms: how much of that ground
 * it kept. A bar can have a huge range and a tiny move, and the pair
 * says something the single number does not.
 */
export declare function unusual(s: Series, i: number, tfMs: number): Reading[];
/** Plain words for a percentile, so the number is not the only cue. */
export declare function describe(r: Reading): string;
/** How the comparison was made, said plainly. */
export declare function basisLabel(b: Basis, n: number): string;
/**
 * Indices in [from, to) whose range sits at or above `pct`.
 *
 * Used to mark the unusual bars on the chart itself. Computed over the
 * visible window only -- the whole point of the readout is the bars you
 * are looking at, and scanning 40,000 to shade 240 would be work done
 * to be thrown away.
 */
export declare function unusualBars(s: Series, from: number, to: number, tfMs: number, pct?: number): number[];
