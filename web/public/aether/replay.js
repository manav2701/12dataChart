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
import { Series } from './series.js';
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
export class Roller {
    src;
    tfMs;
    out;
    srcIdx = 0;
    lastT = -1;
    constructor(src, tfMs, cap = 20_000) {
        this.src = src;
        this.tfMs = tfMs;
        this.out = new Series(cap);
    }
    reset() {
        this.out.clear();
        this.srcIdx = 0;
        this.lastT = -1;
    }
    /** The slot a source timestamp belongs to. */
    slot(t) {
        return t - ((t % this.tfMs) + this.tfMs) % this.tfMs;
    }
    /**
     * Bring the output up to, and including, source bars at or before
     * `endT`. Returns the number of source bars consumed this call.
     */
    advanceTo(endT) {
        // Backwards: nothing to undo, so rebuild. Cheap enough -- a replay
        // window is thousands of bars, not millions -- and it keeps the
        // aggregation a pure function of (source, T).
        if (endT < this.lastT)
            this.reset();
        this.lastT = endT;
        let used = 0;
        const s = this.src;
        const o = this.out;
        while (this.srcIdx < s.len && s.t[this.srcIdx] <= endT) {
            const i = this.srcIdx++;
            used++;
            const slot = this.slot(s.t[i]);
            const n = o.len;
            if (n > 0 && o.t[n - 1] === slot) {
                // Extend the bar in progress. This is the partial bar: it is
                // correct at every instant, not only when the period closes.
                const j = n - 1;
                if (s.h[i] > o.h[j])
                    o.h[j] = s.h[i];
                if (s.l[i] < o.l[j])
                    o.l[j] = s.l[i];
                o.c[j] = s.c[i];
                o.v[j] += s.v[i];
            }
            else {
                o.push(slot, s.o[i], s.h[i], s.l[i], s.c[i], s.v[i]);
            }
        }
        return used;
    }
}
/**
 * One clock driving several Rollers.
 *
 * The whole value of the feature is that the panes cannot disagree, so
 * there is exactly one time here and every pane is a view of it. A
 * design with a clock per pane would drift, and the drift would be
 * small enough to go unnoticed and large enough to mislead.
 */
export class ReplayClock {
    src;
    from;
    to;
    onTick;
    /** Current replay time, in unix ms. */
    t;
    /** Source bars to advance per second of wall time. */
    speed = 4;
    playing = false;
    rollers = [];
    raf = 0;
    last = 0;
    carry = 0;
    constructor(src, from, to, onTick) {
        this.src = src;
        this.from = from;
        this.to = to;
        this.onTick = onTick;
        this.t = from;
    }
    add(tfMs, cap) {
        const r = new Roller(this.src, tfMs, cap);
        r.advanceTo(this.t);
        this.rollers.push(r);
        return r;
    }
    /** Jump anywhere. Rollers rebuild if this is backwards. */
    seek(t) {
        this.t = Math.min(this.to, Math.max(this.from, t));
        for (const r of this.rollers)
            r.advanceTo(this.t);
        this.onTick?.(this.t, this.t >= this.to);
    }
    /** Advance by one source bar. */
    step(barMs) {
        this.seek(this.t + barMs);
    }
    play() {
        if (this.playing)
            return;
        this.playing = true;
        this.last = performance.now();
        this.carry = 0;
        const frame = (now) => {
            if (!this.playing)
                return;
            const dt = Math.min(250, now - this.last); // a backgrounded tab
            this.last = now; // must not fast-forward
            this.carry += (dt / 1000) * this.speed;
            const whole = Math.floor(this.carry);
            if (whole > 0) {
                this.carry -= whole;
                this.seek(this.t + whole * this.srcStep());
            }
            if (this.t >= this.to) {
                this.pause();
                return;
            }
            this.raf = requestAnimationFrame(frame);
        };
        this.raf = requestAnimationFrame(frame);
    }
    pause() {
        this.playing = false;
        if (this.raf)
            cancelAnimationFrame(this.raf);
        this.raf = 0;
        this.onTick?.(this.t, this.t >= this.to);
    }
    /** The spacing of the source series, measured rather than assumed. */
    srcStep() {
        const s = this.src;
        if (s.len < 2)
            return 60_000;
        return s.t[1] - s.t[0];
    }
    /** Every timer and frame this owns, released. */
    destroy() {
        this.pause();
        this.rollers = [];
        this.onTick = undefined;
    }
}
/**
 * The partial bar, described for a reader.
 *
 * Shown next to the coarse pane so it is obvious that the bar on screen
 * is still being written -- the single most important thing to convey,
 * since a viewer who forgets it is reading a finished bar is back to
 * having the answer.
 */
export function partialBar(r, t) {
    const o = r.out;
    if (!o.len)
        return null;
    const i = o.len - 1;
    const elapsed = t - o.t[i];
    return {
        openedAt: o.t[i],
        elapsedMs: Math.max(0, elapsed),
        remainingMs: Math.max(0, r.tfMs - elapsed),
        pctComplete: Math.min(100, Math.max(0, (elapsed / r.tfMs) * 100)),
        o: o.o[i], h: o.h[i], l: o.l[i], c: o.c[i],
    };
}
