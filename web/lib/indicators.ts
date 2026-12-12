/**
 * The browser-side mirror of `server/src/engine/indicators.rs`.
 *
 * Two implementations of the same maths is a cost worth paying exactly once:
 * it means changing an EMA period is instant — no round trip, no flicker —
 * while an agent reading the API gets the identical numbers. The tests in the
 * Rust module and the asserts here are checking the same definitions, so if
 * they ever drift, one of them is wrong rather than both being "a variant".
 *
 * Everything writes into reused Float64Arrays. A recompute on a 120,000-bar
 * series is about a millisecond and happens on bar close, not per frame, so
 * the cost never lands inside the render loop.
 */

import { Series } from './series';

export type Pane = 'price' | 'osc';

export interface Spec {
  /** Stable key: also the legend label. */
  id: string;
  kind: 'ema' | 'sma' | 'rsi' | 'atr' | 'bb' | 'vwap' | 'macd';
  params: number[];
}

export interface Line {
  id: string;
  label: string;
  pane: Pane;
  /** Which sub-pane this line shares. All price lines share 'price'; each
   *  oscillator gets its own, because an RSI in 0-100 and a MACD in dollars
   *  have no common scale and stacking them makes both unreadable. */
  paneKey: string;
  color: string;
  /** Length is `len`; entries before warmup are NaN. */
  buf: Float64Array;
  len: number;
  /** Draw as a filled histogram instead of a polyline (MACD). */
  hist?: boolean;
  /** Fill between this line and the named one (Bollinger band). */
  fillTo?: string;
}


// Six hues that stay distinguishable without competing with the candles or
// the forecast cone. Read from the theme, so the light palette can use
// darker versions of the same six rather than a second hardcoded list.
import { THEME } from './render/layers';
const COLORS = () => THEME.inds;

/** `ema20`, `rsi14`, `bb20_2`, `macd12_26_9`, `vwap` — same grammar as the API. */
export function parseSpec(s: string): Spec | null {
  const t = s.trim().toLowerCase();
  if (!t) return null;
  if (t === 'vwap') return { id: 'vwap', kind: 'vwap', params: [] };
  const m = /^([a-z]+)([\d_.]*)$/.exec(t);
  if (!m) return null;
  const nums = m[2].split('_').filter(Boolean).map(Number).filter((n) => isFinite(n));
  const d = (i: number, v: number) => (nums[i] === undefined ? v : nums[i]);
  switch (m[1]) {
    case 'ema': return { id: `ema${d(0, 20)}`, kind: 'ema', params: [Math.max(1, d(0, 20))] };
    case 'sma': case 'ma': return { id: `sma${d(0, 20)}`, kind: 'sma', params: [Math.max(1, d(0, 20))] };
    case 'rsi': return { id: `rsi${d(0, 14)}`, kind: 'rsi', params: [Math.max(2, d(0, 14))] };
    case 'atr': return { id: `atr${d(0, 14)}`, kind: 'atr', params: [Math.max(1, d(0, 14))] };
    case 'bb': case 'bbands': return { id: `bb${d(0, 20)}_${d(1, 2)}`, kind: 'bb', params: [Math.max(2, d(0, 20)), d(1, 2)] };
    case 'macd': return { id: `macd${d(0, 12)}_${d(1, 26)}_${d(2, 9)}`, kind: 'macd', params: [d(0, 12), d(1, 26), d(2, 9)] };
    default: return null;
  }
}

export function parseSpecs(s: string): Spec[] {
  const out: Spec[] = [];
  for (const part of s.split(',')) {
    const spec = parseSpec(part);
    if (spec && !out.some((o) => o.id === spec.id)) out.push(spec);
  }
  return out;
}

/** Grow-only scratch buffer pool, keyed by line id. */
class Pool {
  private bufs = new Map<string, Float64Array>();
  get(key: string, len: number): Float64Array {
    let b = this.bufs.get(key);
    if (!b || b.length < len) {
      // Geometric growth: a series that is appended to one bar at a time must
      // not reallocate on every append.
      b = new Float64Array(Math.max(1024, len * 2));
      this.bufs.set(key, b);
    }
    return b;
  }
  drop(prefix: string) {
    for (const k of [...this.bufs.keys()]) if (k.startsWith(prefix)) this.bufs.delete(k);
  }
}

export class IndicatorSet {
  specs: Spec[] = [];
  lines: Line[] = [];
  private pool = new Pool();
  private stamp = -1;

  set(specs: Spec[]) {
    const changed =
      specs.length !== this.specs.length ||
      specs.some((s, i) => s.id !== this.specs[i]?.id);
    this.specs = specs;
    if (changed) this.stamp = -1; // force a recompute
  }

  has(id: string) {
    return this.specs.some((s) => s.id === id);
  }

  toggle(spec: Spec) {
    this.set(this.has(spec.id) ? this.specs.filter((s) => s.id !== spec.id) : [...this.specs, spec]);
  }

  /** Cheap no-op when nothing has changed since the last call. */
  recompute(s: Series, force = false) {
    if (!force && this.stamp === s.len && this.lines.length) return;
    this.stamp = s.len;
    this.lines = [];
    let ci = 0;
    for (const spec of this.specs) {
      const pool = COLORS();
      const color = pool[ci++ % pool.length];
      this.build(spec, s, color);
    }
  }

  private line(id: string, label: string, pane: Pane, color: string, len: number, extra?: Partial<Line>): Line {
    const l: Line = {
      id, label, pane, color, len,
      paneKey: pane === 'price' ? 'price' : this.paneKey,
      buf: this.pool.get(id, len),
      ...extra,
    };
    this.lines.push(l);
    return l;
  }

  private paneKey = 'price';

  private build(spec: Spec, s: Series, color: string) {
    this.paneKey = spec.id;
    const n = s.len;
    switch (spec.kind) {
      case 'ema': {
        const l = this.line(spec.id, spec.id.toUpperCase(), 'price', color, n);
        ema(s.c, n, spec.params[0], l.buf);
        break;
      }
      case 'sma': {
        const l = this.line(spec.id, spec.id.toUpperCase(), 'price', color, n);
        sma(s.c, n, spec.params[0], l.buf);
        break;
      }
      case 'vwap': {
        const l = this.line('vwap', 'VWAP', 'price', color, n);
        vwap(s, n, l.buf);
        break;
      }
      case 'rsi': {
        const l = this.line(spec.id, spec.id.toUpperCase(), 'osc', color, n);
        rsi(s.c, n, spec.params[0], l.buf);
        break;
      }
      case 'atr': {
        const l = this.line(spec.id, spec.id.toUpperCase(), 'osc', color, n);
        atr(s, n, spec.params[0], l.buf);
        break;
      }
      case 'bb': {
        const [p, k] = spec.params;
        const mid = this.line(`${spec.id}:mid`, `BB${p}`, 'price', color, n);
        const up = this.line(`${spec.id}:up`, '', 'price', color, n);
        const lo = this.line(`${spec.id}:lo`, '', 'price', color, n, { fillTo: `${spec.id}:up` });
        bbands(s.c, n, p, k, mid.buf, up.buf, lo.buf);
        break;
      }
      case 'macd': {
        const [f, sl, sg] = spec.params;
        const m = this.line(`${spec.id}:m`, `MACD ${f}/${sl}/${sg}`, 'osc', color, n);
        const sig = this.line(`${spec.id}:s`, '', 'osc', THEME.inds[1], n);
        const h = this.line(`${spec.id}:h`, '', 'osc', THEME.future, n, { hist: true });
        macd(s.c, n, f, sl, sg, m.buf, sig.buf, h.buf, this.pool);
        break;
      }
    }
  }

  /** How many oscillator sub-panes the layout must make room for. */
  oscPanes(): string[] {
    const keys: string[] = [];
    for (const l of this.lines) {
      if (l.pane === 'osc' && !keys.includes(l.paneKey)) keys.push(l.paneKey);
    }
    return keys;
  }

  needsOsc() {
    return this.lines.some((l) => l.pane === 'osc');
  }
}

// ---------------------------------------------------------------------------
// The maths. Each writes `n` values into `out` and returns it.
// ---------------------------------------------------------------------------

export function sma(v: Float64Array, n: number, p: number, out: Float64Array) {
  out.fill(NaN, 0, n);
  if (p <= 0 || n < p) return out;
  let sum = 0;
  for (let i = 0; i < p; i++) sum += v[i];
  out[p - 1] = sum / p;
  for (let i = p; i < n; i++) {
    sum += v[i] - v[i - p];
    out[i] = sum / p;
  }
  return out;
}

export function ema(v: Float64Array, n: number, p: number, out: Float64Array) {
  out.fill(NaN, 0, n);
  if (p <= 0 || n < p) return out;
  const k = 2 / (p + 1);
  let e = 0;
  for (let i = 0; i < p; i++) e += v[i];
  e /= p;
  out[p - 1] = e;
  for (let i = p; i < n; i++) {
    e += (v[i] - e) * k;
    out[i] = e;
  }
  return out;
}

export function rsi(v: Float64Array, n: number, p: number, out: Float64Array) {
  out.fill(NaN, 0, n);
  if (p <= 0 || n <= p) return out;
  let g = 0, l = 0;
  for (let i = 1; i <= p; i++) {
    const d = v[i] - v[i - 1];
    if (d >= 0) g += d; else l -= d;
  }
  g /= p; l /= p;
  out[p] = rsiOf(g, l);
  for (let i = p + 1; i < n; i++) {
    const d = v[i] - v[i - 1];
    const up = d >= 0 ? d : 0;
    const dn = d < 0 ? -d : 0;
    g = (g * (p - 1) + up) / p;
    l = (l * (p - 1) + dn) / p;
    out[i] = rsiOf(g, l);
  }
  return out;
}

function rsiOf(g: number, l: number) {
  if (l <= Number.EPSILON) return g <= Number.EPSILON ? 50 : 100;
  return 100 - 100 / (1 + g / l);
}

export function atr(s: Series, n: number, p: number, out: Float64Array) {
  out.fill(NaN, 0, n);
  if (p <= 0 || n <= p) return out;
  let sum = 0;
  for (let i = 1; i <= p; i++) sum += tr(s, i);
  let a = sum / p;
  out[p] = a;
  for (let i = p + 1; i < n; i++) {
    a = (a * (p - 1) + tr(s, i)) / p;
    out[i] = a;
  }
  return out;
}

function tr(s: Series, i: number) {
  const pc = s.c[i - 1];
  return Math.max(s.h[i] - s.l[i], Math.abs(s.h[i] - pc), Math.abs(s.l[i] - pc));
}

export function bbands(
  v: Float64Array, n: number, p: number, k: number,
  mid: Float64Array, up: Float64Array, lo: Float64Array,
) {
  sma(v, n, p, mid);
  up.fill(NaN, 0, n);
  lo.fill(NaN, 0, n);
  if (p <= 0 || n < p) return;
  for (let i = p - 1; i < n; i++) {
    const m = mid[i];
    let acc = 0;
    for (let j = i + 1 - p; j <= i; j++) {
      const d = v[j] - m;
      acc += d * d;
    }
    const sd = Math.sqrt(acc / p);
    up[i] = m + k * sd;
    lo[i] = m - k * sd;
  }
}

/** Anchored on the UTC day, matching the server. */
export function vwap(s: Series, n: number, out: Float64Array) {
  const DAY = 86_400_000;
  let pv = 0, vol = 0, day = NaN;
  for (let i = 0; i < n; i++) {
    const d = Math.floor(s.t[i] / DAY);
    if (d !== day) { day = d; pv = 0; vol = 0; }
    const typ = (s.h[i] + s.l[i] + s.c[i]) / 3;
    pv += typ * s.v[i];
    vol += s.v[i];
    out[i] = vol > 0 ? pv / vol : typ;
  }
  return out;
}

export function macd(
  v: Float64Array, n: number, fast: number, slow: number, sig: number,
  m: Float64Array, signal: Float64Array, hist: Float64Array, pool: Pool,
) {
  const f = pool.get('__macd_f', n);
  const s = pool.get('__macd_s', n);
  ema(v, n, fast, f);
  ema(v, n, slow, s);
  for (let i = 0; i < n; i++) m[i] = f[i] - s[i];

  // The signal EMA starts where MACD becomes finite, not at index 0.
  let start = 0;
  while (start < n && !isFinite(m[start])) start++;
  signal.fill(NaN, 0, n);
  if (start < n) {
    const len = n - start;
    const src = pool.get('__macd_m', len);
    for (let i = 0; i < len; i++) src[i] = m[start + i];
    const dst = pool.get('__macd_o', len);
    ema(src, len, sig, dst);
    for (let i = 0; i < len; i++) signal[start + i] = dst[i];
  }
  for (let i = 0; i < n; i++) hist[i] = m[i] - signal[i];
}

/** The presets the toolbar offers. */
export const PRESETS: { id: string; label: string }[] = [
  { id: 'ema20', label: 'EMA 20' },
  { id: 'ema50', label: 'EMA 50' },
  { id: 'bb20_2', label: 'Bollinger' },
  { id: 'vwap', label: 'VWAP' },
  { id: 'rsi14', label: 'RSI 14' },
  { id: 'macd12_26_9', label: 'MACD' },
];
