/**
 * Horizon on the client: fetch the forecast, hold two density grids, and
 * hand the renderer something it can blit.
 *
 * The chart draws the cloud by scaling a tiny offscreen canvas — the grid is
 * 60x192, about 11,000 pixels — up into the forward region with the
 * browser's own bilinear filtering. That is a WebGL2 `R32F` texture and a
 * colormap shader in four lines of Canvas2D, with no context to lose, no
 * shader to compile, and no second rendering path to keep alive. The
 * published plan budgeted an hour for the WebGL version and warned it could
 * eat two; this cost ten minutes and looks the same at this size.
 *
 * The 300ms crossfade between the old grid and the new one is what makes the
 * cloud breathe as data arrives rather than snap. That is the whole "living"
 * quality, for about fifteen lines.
 */

import { apiBase } from './transport';

export interface Quantiles {
  p10: number[];
  p25: number[];
  p50: number[];
  p75: number[];
  p90: number[];
}

export interface Calibration {
  coverage_80: number;
  crps: number;
  crps_pct: number;
  median_error_pct: number;
  n: number;
  pending: number;
}

export interface Ghost {
  label: string;
  terminal: number;
  path: number[];
}

export interface Grid {
  cols: number;
  rows: number;
  lo: number;
  hi: number;
  /** One byte per cell, column-major, row 0 lowest price. */
  cells_b64: string;
}

export interface Forecast {
  symbol: string;
  interval: string;
  origin: number;
  origin_t: number;
  steps: number;
  step_ms: number;
  times: number[];
  model: { kind: string; paths: number; block: number; lookback_used: number; description: string };
  n_paths: number;
  quantiles: Quantiles;
  terminal: { mean: number; sd: number; p05: number; p95: number; prob_above_origin: number };
  ghosts: Ghost[];
  calibration: Calibration;
  drivers: string[];
  density?: Grid;
  /** Present only on a hindcast: the cone was built in the past, and this
      is what the market actually did inside it. */
  hindcast?: {
    back: number;
    scored: number;
    complete: boolean;
    actual: number[];
    inside_80_band: number;
    coverage: number;
    landed_at_percentile: number | null;
    note: string;
  };
  condition?: {
    description: string;
    probability: number;
    matched_paths: number;
    total_paths: number;
    /** False when too few paths matched for the cloud to mean anything. */
    distribution_available: boolean;
    note: string;
  };
}

export const DENSITY_ROWS = 160;
/** Crossfade duration between successive clouds. */
const FADE_MS = 300;

/**
 * Holds the current and previous density grid and paints them into a small
 * offscreen canvas, crossfading between the two.
 */
export class Cloud {
  private cv = document.createElement('canvas');
  private ctx = this.cv.getContext('2d', { willReadFrequently: false })!;
  private img?: ImageData;
  private prev?: Float32Array;
  private cur?: Float32Array;
  private cols = 0;
  private rows = 0;
  private at = 0;

  /** Accept a new grid; the crossfade starts now. */
  push(g: Grid) {
    const n = g.cols * g.rows;
    if (g.cols !== this.cols || g.rows !== this.rows) {
      this.cols = g.cols;
      this.rows = g.rows;
      this.cv.width = g.cols;
      this.cv.height = g.rows;
      this.img = this.ctx.createImageData(g.cols, g.rows);
      this.prev = undefined;
    }
    this.prev = this.cur;
    const next = decode(g.cells_b64, n);
    if (!next) return;
    smooth(next, g.cols, g.rows);
    this.cur = next;
    this.at = performance.now();
  }

  get ready() {
    return !!this.cur;
  }

  /** True while the crossfade is still running, so the engine keeps repainting. */
  get animating() {
    return !!this.prev && performance.now() - this.at < FADE_MS;
  }

  /**
   * Rasterise into the offscreen canvas and return it. Row 0 of the grid is
   * the lowest price, and canvas y grows downward, so rows are written
   * bottom-up here rather than flipped by the caller.
   */
  render(): HTMLCanvasElement | null {
    const cur = this.cur;
    if (!cur || !this.img) return null;
    const t = this.prev ? Math.min(1, (performance.now() - this.at) / FADE_MS) : 1;
    const prev = this.prev;
    const d = this.img.data;
    const { cols, rows } = this;

    for (let x = 0; x < cols; x++) {
      const fade = 1 - 0.4 * (x / Math.max(1, cols - 1));
      for (let y = 0; y < rows; y++) {
        const src = x * rows + y;
        let v = cur[src];
        if (prev && t < 1) v = prev[src] * (1 - t) + v * t;
        // gamma < 1 lifts the thin outer density so the cone's edges are
        // visible instead of crushed to black.
        // The ramp is a lookup, not a computation: this loop runs for every
        // cell of every frame of the crossfade, and the obvious version
        // allocated two arrays per pixel — 23,000 allocations a frame, which
        // was most of the frame cost.
        const k = v <= 0 ? 0 : (LUT_N - 1) * Math.min(1, v);
        const px = ((rows - 1 - y) * cols + x) * 4;
        const o = (k | 0) * 4;
        d[px] = LUT[o];
        d[px + 1] = LUT[o + 1];
        d[px + 2] = LUT[o + 2];
        // Fade with distance into the future. The cone is already wider
        // further out, but width alone reads as a shape; losing substance
        // as well reads as losing confidence, which is the actual claim.
        d[px + 3] = LUT[o + 3] * fade;
      }
    }
    this.ctx.putImageData(this.img, 0, 0);
    return this.cv;
  }
}

/** base64 of one byte per cell, back to normalised floats. */
function decode(b64: string, n: number): Float32Array | null {
  if (!b64) return null;
  let bin: string;
  try {
    bin = atob(b64);
  } catch {
    return null;
  }
  const out = new Float32Array(n);
  const m = Math.min(n, bin.length);
  for (let i = 0; i < m; i++) out[i] = bin.charCodeAt(i) / 255;
  return out;
}

/**
 * Three-tap separable blur over the density grid.
 *
 * 2,000 paths across 160 price bins leaves about a dozen paths per cell, so
 * the raw grid is visibly grainy — it looks like noise rather than a
 * distribution, which is the opposite of what it is. Smoothing costs one
 * pass over 10,000 cells and is the difference between a speckled blob and
 * something that reads as a probability density. Wider vertically than
 * horizontally, because neighbouring price bins really are neighbours while
 * neighbouring columns are different points in time.
 */
function smooth(a: Float32Array, cols: number, rows: number) {
  const tmp = new Float32Array(a.length);
  // Vertical pass, 5-tap.
  for (let x = 0; x < cols; x++) {
    const base = x * rows;
    for (let y = 0; y < rows; y++) {
      const m2 = a[base + Math.max(0, y - 2)];
      const m1 = a[base + Math.max(0, y - 1)];
      const p1 = a[base + Math.min(rows - 1, y + 1)];
      const p2 = a[base + Math.min(rows - 1, y + 2)];
      tmp[base + y] = (m2 + 2 * m1 + 3 * a[base + y] + 2 * p1 + p2) / 9;
    }
  }
  // Horizontal pass, 3-tap.
  for (let x = 0; x < cols; x++) {
    const l = Math.max(0, x - 1) * rows;
    const r = Math.min(cols - 1, x + 1) * rows;
    const c = x * rows;
    for (let y = 0; y < rows; y++) {
      a[c + y] = (tmp[l + y] + 2 * tmp[c + y] + tmp[r + y]) / 4;
    }
  }
  // Renormalise each column: the blur bleeds peaks down, and the cloud
  // should still reach full intensity along its spine.
  for (let x = 0; x < cols; x++) {
    const base = x * rows;
    let m = 0;
    for (let y = 0; y < rows; y++) if (a[base + y] > m) m = a[base + y];
    if (m > 0) {
      const inv = 1 / m;
      for (let y = 0; y < rows; y++) a[base + y] *= inv;
    }
  }
}

const LUT_N = 256;
/** RGBA lookup table, built once. */
const LUT = (() => {
  const t = new Uint8ClampedArray(LUT_N * 4);
  for (let i = 0; i < LUT_N; i++) {
    const v = i / (LUT_N - 1);
    // Gamma above 1 now, not below. The old 0.55 lifted the sparse outer
    // density so hard that the whole cone sat near full brightness and
    // read as one glowing blob; 1.35 keeps the thin tails thin and lets
    // the spine be the only bright part.
    const a = Math.pow(v, 1.35);
    const c = ramp(a);
    t[i * 4] = c[0];
    t[i * 4 + 1] = c[1];
    t[i * 4 + 2] = c[2];
    // Peak opacity 0.42. The cloud is the texture behind the bands, not
    // the subject: the grid and the price axis have to stay readable
    // through it or the chart stops being a chart.
    t[i * 4 + 3] = Math.round(Math.min(1, a) * 132);
  }
  return t;
})();

/**
 * Density → colour.
 *
 * One hue, low saturation, no warm core.
 *
 * The first version ran indigo → accent blue → warm cream and composited
 * with `lighter`, which is how you draw a lens flare: additive blending
 * over a dark chart turns any overlap into glow, and a second hue at the
 * centre made it read as a heatmap pasted over the candles rather than
 * part of them. Professional forecast charts — the Bank of England fan is
 * the canonical one — are monochrome and let shape carry the information.
 * So this is a single blue, lifting only in value, and it is drawn
 * source-over like everything else on the canvas.
 */
function ramp(a: number): [number, number, number] {
  const stops: [number, number, number, number][] = [
    [0.0, 46, 60, 104],
    [0.45, 78, 104, 176],
    [0.8, 126, 158, 228],
    [1.0, 170, 196, 248],
  ];
  for (let i = 1; i < stops.length; i++) {
    if (a <= stops[i][0]) {
      const [a0, r0, g0, b0] = stops[i - 1];
      const [a1, r1, g1, b1] = stops[i];
      const u = (a - a0) / (a1 - a0 || 1);
      return [r0 + (r1 - r0) * u, g0 + (g1 - g0) * u, b0 + (b1 - b0) * u].map(Math.round) as
        [number, number, number];
    }
  }
  return [170, 196, 248];
}

export interface HorizonOpts {
  symbol: string;
  interval: string;
  steps: number;
  model?: string;
  density?: number;
}

export async function fetchForecast(o: HorizonOpts, signal?: AbortSignal): Promise<Forecast | null> {
  const q = new URLSearchParams({
    interval: o.interval,
    steps: String(o.steps),
    density: String(o.density ?? DENSITY_ROWS),
  });
  if (o.model) q.set('model', o.model);
  const r = await fetch(`${apiBase()}/v1/horizon/${o.symbol}?${q}`, { signal });
  if (!r.ok) return null;
  return r.json();
}

/**
 * The same forecast, made `back` bars ago, over bars that have since
 * happened. The server builds it from a fresh ensemble and records nothing,
 * so asking for one never disturbs the live cone or its calibration.
 */
export async function fetchHindcast(
  o: HorizonOpts & { back: number },
  signal?: AbortSignal,
): Promise<Forecast | null> {
  const q = new URLSearchParams({
    interval: o.interval,
    steps: String(o.steps),
    back: String(o.back),
    density: String(o.density ?? DENSITY_ROWS),
  });
  if (o.model) q.set('model', o.model);
  const r = await fetch(`${apiBase()}/v1/horizon/${o.symbol}/hindcast?${q}`, { signal });
  if (!r.ok) return null;
  return r.json();
}

export async function fetchConditional(
  o: HorizonOpts,
  condition: Record<string, number | undefined>,
  signal?: AbortSignal,
): Promise<Forecast | null> {
  const r = await fetch(`${apiBase()}/v1/horizon/${o.symbol}/condition`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    signal,
    body: JSON.stringify({
      interval: o.interval,
      steps: o.steps,
      density: o.density ?? DENSITY_ROWS,
      ...condition,
    }),
  });
  if (!r.ok) return null;
  return r.json();
}
