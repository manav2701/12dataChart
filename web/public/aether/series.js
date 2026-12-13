/**
 * Bars as parallel typed arrays. Never one JS object per bar: 100k bars as
 * objects is ~30MB of heap and a GC pause in the middle of a pan; as
 * Float64Arrays it is 4.8MB and no pauses.
 */
export class Series {
    cap;
    len = 0;
    t;
    o;
    h;
    l;
    c;
    v;
    constructor(cap = 200_000) {
        this.cap = cap;
        this.t = new Float64Array(cap);
        this.o = new Float64Array(cap);
        this.h = new Float64Array(cap);
        this.l = new Float64Array(cap);
        this.c = new Float64Array(cap);
        this.v = new Float64Array(cap);
    }
    clear() {
        this.len = 0;
    }
    /** Drop the oldest half when full. Amortised O(1), happens ~never. */
    compact() {
        const keep = this.cap >> 1;
        const from = this.len - keep;
        for (const a of [this.t, this.o, this.h, this.l, this.c, this.v]) {
            a.copyWithin(0, from, this.len);
        }
        this.len = keep;
    }
    push(t, o, h, l, c, v) {
        if (this.len >= this.cap)
            this.compact();
        const i = this.len++;
        this.t[i] = t;
        this.o[i] = o;
        this.h[i] = h;
        this.l[i] = l;
        this.c[i] = c;
        this.v[i] = v;
    }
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
    upsert(t, o, h, l, c, v) {
        const n = this.len;
        if (n === 0) {
            this.push(t, o, h, l, c, v);
            return true;
        }
        const last = this.t[n - 1];
        if (t === last) {
            const i = n - 1;
            this.o[i] = o;
            this.h[i] = h;
            this.l[i] = l;
            this.c[i] = c;
            this.v[i] = v;
            return false;
        }
        if (t > last) {
            this.push(t, o, h, l, c, v);
            return true;
        }
        const i = this.indexAt(t);
        if (i >= 0 && this.t[i] === t) {
            this.o[i] = o;
            this.h[i] = h;
            this.l[i] = l;
            this.c[i] = c;
            this.v[i] = v;
            this.corrections++;
            return false;
        }
        // Older than everything we hold, or not on this timeframe's grid.
        this.rejected++;
        return false;
    }
    /** Late bars that were applied in place. Shown, not hidden. */
    corrections = 0;
    /** Bars refused because no slot of theirs exists. Should stay at zero. */
    rejected = 0;
    lastClose() {
        return this.len ? this.c[this.len - 1] : 0;
    }
    /** Largest index with t[i] <= time, or -1. */
    indexAt(time) {
        let lo = 0, hi = this.len - 1, best = -1;
        while (lo <= hi) {
            const mid = (lo + hi) >> 1;
            if (this.t[mid] <= time) {
                best = mid;
                lo = mid + 1;
            }
            else {
                hi = mid - 1;
            }
        }
        return best;
    }
}
