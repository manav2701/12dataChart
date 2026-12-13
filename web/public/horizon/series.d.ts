/**
 * Bars as parallel typed arrays. Never one JS object per bar: 100k bars as
 * objects is ~30MB of heap and a GC pause in the middle of a pan; as
 * Float64Arrays it is 4.8MB and no pauses.
 */
export declare class Series {
    cap: number;
    len: number;
    t: Float64Array;
    o: Float64Array;
    h: Float64Array;
    l: Float64Array;
    c: Float64Array;
    v: Float64Array;
    constructor(cap?: number);
    clear(): void;
    /** Drop the oldest half when full. Amortised O(1), happens ~never. */
    private compact;
    push(t: number, o: number, h: number, l: number, c: number, v: number): void;
    /**
     * Apply one bar, wherever in time it belongs.
     *
     * Three cases, and the third is the one that is usually got wrong:
     *
     *  - Same timestamp as the newest bar: replace it. This is the common
     *    path, a bar being revised while it is still open, and it is why
     *    applying the same frame twice is harmless.
     *  - Newer: append.
     *  - OLDER than the newest bar: a correction that arrived late. This
     *    used to be dropped on the floor with a comment calling it stale.
     *    It is not stale -- it is the exchange, or our own reconnect,
     *    telling us that a bar we have already drawn was wrong. Dropping it
     *    leaves the chart permanently disagreeing with the venue, silently,
     *    which is exactly the failure the sequence numbers exist to catch.
     *
     * A late bar is found by binary search and written in place. It cannot
     * be inserted BETWEEN two bars, because the series is a dense array of
     * fixed-width timeframe slots: a timestamp that lands between two bars
     * is not a bar we are missing, it is a bar that does not belong to this
     * timeframe, and that one is still refused.
     */
    upsert(t: number, o: number, h: number, l: number, c: number, v: number): boolean;
    /** Late bars that were applied in place. Shown, not hidden. */
    corrections: number;
    /** Bars refused because no slot of theirs exists. Should stay at zero. */
    rejected: number;
    lastClose(): number;
    /** Largest index with t[i] <= time, or -1. */
    indexAt(time: number): number;
}
