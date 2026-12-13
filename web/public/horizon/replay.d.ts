/**
 * Replay the same move on several timeframes at once, on one clock.
 *
 * This was the highest-scoring feature request we found anywhere in the
 * research -- 231 points, asked for in 2022, still not built. The ask is
 * simple to state: step through history bar by bar and watch the minute
 * chart and the hour chart advance TOGETHER, because that is how you
 * actually read a move. The hour chart tells you where you are; the
 * minute chart tells you what is happening.
 *
 * What makes it hard, and what every half-implementation gets wrong, is
 * LOOKAHEAD.
 *
 * At replay time T, partway through a fifteen-minute period, the
 * fifteen-minute chart must show the bar AS IT LOOKED AT T -- open set,
 * high and low only as far as price has travelled, close sitting at the
 * last trade. It must not show the finished bar. The finished bar
 * contains the next eleven minutes, and a replay that shows it is
 * showing you the answer while asking you to guess. You will think you
 * read the move correctly. You did not; you read the future.
 *
 * So the higher timeframes here are never taken from stored higher
 * timeframe bars, even though the server has them and it would be
 * faster. They are rebuilt from the finest series we hold, truncated at
 * T. The partial bar falls out of that for free, which is the point:
 * the only way to be sure there is no lookahead is to make lookahead
 * unrepresentable.
 *
 * Core layer. No DOM, no canvas, no framework.
 */
import { Series } from './series';
/**
 * Rolls one fine-grained series up into a coarser one, incrementally.
 *
 * Holds its own position in the source so that advancing the clock
 * touches only the bars that are new. Scrubbing backwards is detected
 * and starts again, which is correct rather than clever: a bar part-way
 * through cannot be un-aggregated, because the information needed to
 * undo it (which trades belonged to the part being removed) is exactly
 * what aggregation threw away.
 */
export declare class Roller {
    private src;
    readonly tfMs: number;
    readonly out: Series;
    private srcIdx;
    private lastT;
    constructor(src: Series, tfMs: number, cap?: number);
    reset(): void;
    /** The slot a source timestamp belongs to. */
    private slot;
    /**
     * Bring the output up to, and including, source bars at or before
     * `endT`. Returns the number of source bars consumed this call.
     */
    advanceTo(endT: number): number;
}
/**
 * One clock driving several Rollers.
 *
 * The whole value of the feature is that the panes cannot disagree, so
 * there is exactly one time here and every pane is a view of it. A
 * design with a clock per pane would drift, and the drift would be
 * small enough to go unnoticed and large enough to mislead.
 */
export declare class ReplayClock {
    private src;
    readonly from: number;
    readonly to: number;
    private onTick?;
    /** Current replay time, in unix ms. */
    t: number;
    /** Source bars to advance per second of wall time. */
    speed: number;
    playing: boolean;
    private rollers;
    private raf;
    private last;
    private carry;
    constructor(src: Series, from: number, to: number, onTick?: ((t: number, done: boolean) => void) | undefined);
    add(tfMs: number, cap?: number): Roller;
    /** Jump anywhere. Rollers rebuild if this is backwards. */
    seek(t: number): void;
    /** Advance by one source bar. */
    step(barMs: number): void;
    play(): void;
    pause(): void;
    /** The spacing of the source series, measured rather than assumed. */
    private srcStep;
    /** Every timer and frame this owns, released. */
    destroy(): void;
}
/**
 * The partial bar, described for a reader.
 *
 * Shown next to the coarse pane so it is obvious that the bar on screen
 * is still being written -- the single most important thing to convey,
 * since a viewer who forgets it is reading a finished bar is back to
 * having the answer.
 */
export declare function partialBar(r: Roller, t: number): {
    openedAt: number;
    elapsedMs: number;
    remainingMs: number;
    pctComplete: number;
    o: number;
    h: number;
    l: number;
    c: number;
} | null;
