/**
 * Chart types, drawn by us.
 *
 * Every one of these reads straight from the Series' typed arrays and
 * touches only the bars inside the current view. Nothing here builds a
 * second copy of the series: Heikin-Ashi, which genuinely needs derived
 * values, computes them into scratch arrays the width of the window and
 * reuses those arrays between frames.
 */
import { Series } from '../series';
import { THEME, type Geom, type View, idxToX, priceToY } from './layers';

export type ChartType =
  | 'candlestick'
  | 'hollowCandle'
  | 'heikinAshi'
  | 'bar'
  | 'line'
  | 'stepLine'
  | 'area'
  | 'baseline';

export const CHART_TYPES: ChartType[] = [
  'candlestick', 'hollowCandle', 'heikinAshi', 'bar',
  'line', 'stepLine', 'area', 'baseline',
];

export const CHART_TYPE_LABEL: Record<ChartType, string> = {
  candlestick: 'Candles',
  hollowCandle: 'Hollow',
  heikinAshi: 'Heikin-Ashi',
  bar: 'OHLC bars',
  line: 'Line',
  stepLine: 'Step',
  area: 'Area',
  baseline: 'Baseline',
};

/** Reused across frames so a repaint allocates nothing. */
const scratch = {
  n: 0,
  o: new Float64Array(0),
  h: new Float64Array(0),
  l: new Float64Array(0),
  c: new Float64Array(0),
};

function room(n: number) {
  if (scratch.o.length < n) {
    const cap = 1 << Math.ceil(Math.log2(Math.max(64, n)));
    scratch.o = new Float64Array(cap);
    scratch.h = new Float64Array(cap);
    scratch.l = new Float64Array(cap);
    scratch.c = new Float64Array(cap);
  }
  scratch.n = n;
}

/**
 * Heikin-Ashi for [first..last] only.
 *
 * The transform is recursive -- each bar's open is the average of the
 * previous HA bar's open and close -- so starting at an arbitrary scroll
 * position needs a seed. We warm up over the preceding `WARM` real bars,
 * which is far more than enough: the recursion is a first-order filter
 * with a factor of a half, so a wrong seed is down to one part in a
 * million after twenty bars and invisible long before that. The
 * alternative, deriving the whole series from bar zero, would cost a
 * second full copy of history to show forty bars on screen.
 */
const WARM = 32;

function heikin(s: Series, first: number, last: number) {
  const n = last - first + 1;
  room(n);
  const start = Math.max(0, first - WARM);
  let prevOpen = (s.o[start] + s.c[start]) / 2;
  let prevClose = (s.o[start] + s.h[start] + s.l[start] + s.c[start]) / 4;

  for (let i = start; i <= last; i++) {
    const hc = (s.o[i] + s.h[i] + s.l[i] + s.c[i]) / 4;
    const ho = i === start ? (s.o[i] + s.c[i]) / 2 : (prevOpen + prevClose) / 2;
    prevOpen = ho;
    prevClose = hc;
    if (i >= first) {
      const k = i - first;
      scratch.o[k] = ho;
      scratch.c[k] = hc;
      scratch.h[k] = Math.max(s.h[i], ho, hc);
      scratch.l[k] = Math.min(s.l[i], ho, hc);
    }
  }
}

function stroke(ctx: CanvasRenderingContext2D, p: Path2D, col: string, w: number) {
  ctx.strokeStyle = col;
  ctx.lineWidth = w;
  ctx.lineJoin = 'round';
  ctx.lineCap = 'butt';
  ctx.stroke(p);
}

/**
 * Open-high-low-close bars: a vertical range with an open tick to the left
 * and a close tick to the right. The oldest chart type there is, and still
 * the most legible one when bars are narrow.
 */
export function drawOHLC(
  ctx: CanvasRenderingContext2D, g: Geom, v: View, s: Series,
  first: number, last: number, bw: number,
) {
  const tick = Math.max(1, Math.min(bw * 0.36, 10));
  const up = new Path2D();
  const down = new Path2D();

  for (let i = first; i <= last; i++) {
    const x = Math.round(idxToX(i, g, v)) + 0.5;
    const p = s.c[i] >= s.o[i] ? up : down;
    p.moveTo(x, priceToY(s.h[i], g, v));
    p.lineTo(x, priceToY(s.l[i], g, v));
    const yO = Math.round(priceToY(s.o[i], g, v)) + 0.5;
    const yC = Math.round(priceToY(s.c[i], g, v)) + 0.5;
    p.moveTo(x - tick, yO); p.lineTo(x, yO);
    p.moveTo(x, yC); p.lineTo(x + tick, yC);
  }

  stroke(ctx, up, THEME.up, 1.4);
  stroke(ctx, down, THEME.down, 1.4);
}

/**
 * Line, step, area and baseline all walk the same closes; they differ only
 * in how the path is closed and filled, so they share one pass.
 */
export function drawLineish(
  ctx: CanvasRenderingContext2D, g: Geom, v: View, s: Series,
  first: number, last: number, kind: 'line' | 'stepLine' | 'area' | 'baseline',
) {
  if (last <= first) return;
  const path = new Path2D();
  let px = idxToX(first, g, v);
  let py = priceToY(s.c[first], g, v);
  path.moveTo(px, py);

  for (let i = first + 1; i <= last; i++) {
    const x = idxToX(i, g, v);
    const y = priceToY(s.c[i], g, v);
    if (kind === 'stepLine') {
      path.lineTo(x, py);
      path.lineTo(x, y);
    } else {
      path.lineTo(x, y);
    }
    px = x; py = y;
  }

  if (kind === 'line' || kind === 'stepLine') {
    stroke(ctx, path, THEME.accent, 1.6);
    return;
  }

  if (kind === 'area') {
    const fill = new Path2D(path);
    fill.lineTo(px, g.plotH);
    fill.lineTo(idxToX(first, g, v), g.plotH);
    fill.closePath();
    const grad = ctx.createLinearGradient(0, 0, 0, g.plotH);
    grad.addColorStop(0, THEME.accent + '55');
    grad.addColorStop(1, THEME.accent + '00');
    ctx.fillStyle = grad;
    ctx.fill(fill);
    stroke(ctx, path, THEME.accent, 1.6);
    return;
  }

  // Baseline: the first visible close is the zero line, and the series is
  // coloured and filled by which side of it price is on. It answers "how
  // am I doing since the left edge of this screen", which is the question
  // a line chart silently refuses to answer.
  const base = s.c[first];
  const yBase = priceToY(base, g, v);
  ctx.save();
  for (const side of ['up', 'down'] as const) {
    ctx.beginPath();
    ctx.rect(0, side === 'up' ? 0 : yBase, g.plotW, side === 'up' ? yBase : g.plotH - yBase);
    ctx.clip();
    const fill = new Path2D(path);
    fill.lineTo(px, yBase);
    fill.lineTo(idxToX(first, g, v), yBase);
    fill.closePath();
    ctx.fillStyle = (side === 'up' ? THEME.up : THEME.down) + '33';
    ctx.fill(fill);
    stroke(ctx, path, side === 'up' ? THEME.up : THEME.down, 1.6);
    ctx.restore();
    ctx.save();
  }
  ctx.restore();

  ctx.save();
  ctx.strokeStyle = THEME.grid;
  ctx.setLineDash([4, 4]);
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(0, Math.round(yBase) + 0.5);
  ctx.lineTo(g.plotW, Math.round(yBase) + 0.5);
  ctx.stroke();
  ctx.restore();
}

/**
 * Candle bodies and wicks, hollow or filled.
 *
 * Hollow candles carry one more bit than ordinary ones: the outline says
 * whether the bar closed above its open, the fill says whether it closed
 * above the PREVIOUS close. A green hollow candle that is drifting down
 * against yesterday reads differently from a green filled one, and on an
 * ordinary chart those are the same picture.
 */
export function drawCandleBodies(
  ctx: CanvasRenderingContext2D, g: Geom, v: View, s: Series,
  first: number, last: number, bw: number, hollow: boolean, ha: boolean,
) {
  if (ha) heikin(s, first, last);
  const O = ha ? scratch.o : s.o;
  const H = ha ? scratch.h : s.h;
  const L = ha ? scratch.l : s.l;
  const C = ha ? scratch.c : s.c;
  const off = ha ? first : 0;

  const body = Math.max(1, Math.min(bw * 0.72, 28));
  const half = body / 2;

  const upWick = new Path2D(), downWick = new Path2D();
  const upFill = new Path2D(), downFill = new Path2D();
  const upLine = new Path2D(), downLine = new Path2D();

  for (let i = first; i <= last; i++) {
    const k = i - off;
    const o = O[k], h = H[k], l = L[k], c = C[k];
    const x = idxToX(i, g, v);
    const xw = Math.round(x) + 0.5;
    const rising = c >= o;

    (rising ? upWick : downWick).moveTo(xw, priceToY(h, g, v));
    (rising ? upWick : downWick).lineTo(xw, priceToY(l, g, v));

    const yO = priceToY(o, g, v);
    const yC = priceToY(c, g, v);
    const top = Math.min(yO, yC);
    const ht = Math.max(1, Math.abs(yC - yO));

    if (!hollow) {
      (rising ? upFill : downFill).rect(x - half, top, body, ht);
      continue;
    }
    // Hollow when up against the previous close, filled when down. The
    // leftmost visible bar has no predecessor in the window, so it is
    // compared against its own open and simply follows its own direction.
    const k1 = k - 1;
    const prev = k1 >= 0 ? C[k1] : o;
    const target = c >= prev ? upLine : downLine;
    const solid = c < prev ? (rising ? upFill : downFill) : null;
    target.rect(Math.round(x - half) + 0.5, Math.round(top) + 0.5, body, ht);
    if (solid) solid.rect(x - half, top, body, ht);
  }

  stroke(ctx, upWick, THEME.up, 1);
  stroke(ctx, downWick, THEME.down, 1);
  ctx.fillStyle = THEME.up; ctx.fill(upFill);
  ctx.fillStyle = THEME.down; ctx.fill(downFill);
  if (hollow) {
    stroke(ctx, upLine, THEME.up, 1.2);
    stroke(ctx, downLine, THEME.down, 1.2);
  }
}
