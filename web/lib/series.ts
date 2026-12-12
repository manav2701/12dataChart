/**
 * Bars as parallel typed arrays. Never one JS object per bar: 100k bars as
 * objects is ~30MB of heap and a GC pause in the middle of a pan; as
 * Float64Arrays it is 4.8MB and no pauses.
 */
export class Series {
  cap: number;
  len = 0;
  t: Float64Array;
  o: Float64Array;
  h: Float64Array;
  l: Float64Array;
  c: Float64Array;
  v: Float64Array;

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
  private compact() {
    const keep = this.cap >> 1;
    const from = this.len - keep;
    for (const a of [this.t, this.o, this.h, this.l, this.c, this.v]) {
      a.copyWithin(0, from, this.len);
    }
    this.len = keep;
  }

  push(t: number, o: number, h: number, l: number, c: number, v: number) {
    if (this.len >= this.cap) this.compact();
    const i = this.len++;
    this.t[i] = t; this.o[i] = o; this.h[i] = h; this.l[i] = l; this.c[i] = c; this.v[i] = v;
  }

  /** Replace the newest bar if the timestamp matches, otherwise append. */
  upsert(t: number, o: number, h: number, l: number, c: number, v: number) {
    const n = this.len;
    if (n > 0 && this.t[n - 1] === t) {
      const i = n - 1;
      this.o[i] = o; this.h[i] = h; this.l[i] = l; this.c[i] = c; this.v[i] = v;
      return false;
    }
    if (n > 0 && t < this.t[n - 1]) return false; // stale, ignore
    this.push(t, o, h, l, c, v);
    return true;
  }

  lastClose() {
    return this.len ? this.c[this.len - 1] : 0;
  }

  /** Largest index with t[i] <= time, or -1. */
  indexAt(time: number) {
    let lo = 0, hi = this.len - 1, best = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (this.t[mid] <= time) { best = mid; lo = mid + 1; } else { hi = mid - 1; }
    }
    return best;
  }
}
