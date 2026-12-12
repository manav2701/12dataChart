import { Series } from '../series';

export interface Theme {
  bg: string; grid: string; text: string; dim: string;
  up: string; down: string; upFill: string; downFill: string;
  accent: string;
}

export const THEME: Theme = {
  bg: '#0a0b0d',
  grid: '#15181f',
  text: '#e6e8ec',
  dim: '#7b8291',
  up: '#26c08a',
  down: '#f0556d',
  upFill: '#26c08a',
  downFill: '#f0556d',
  accent: '#6c8cff',
};

export interface Geom {
  w: number; h: number;
  padR: number; padB: number;
  plotW: number; plotH: number;
  volH: number;
}

export interface View {
  i0: number;    // left-most bar index, fractional for smooth panning
  span: number;  // bars across the plot
  pMin: number;
  pMax: number;
}

export function niceStep(raw: number) {
  if (!isFinite(raw) || raw <= 0) return 1;
  const mag = Math.pow(10, Math.floor(Math.log10(raw)));
  const n = raw / mag;
  const step = n <= 1 ? 1 : n <= 2 ? 2 : n <= 2.5 ? 2.5 : n <= 5 ? 5 : 10;
  return step * mag;
}

export function fmtPrice(p: number, step = 0) {
  const dp = step >= 100 ? 0 : step >= 1 ? 2 : step >= 0.01 ? 4 : 6;
  return p.toLocaleString('en-US', { minimumFractionDigits: dp, maximumFractionDigits: dp });
}

export function fmtTime(ms: number, spanMs: number) {
  const d = new Date(ms);
  const p = (n: number) => String(n).padStart(2, '0');
  if (spanMs < 2 * 86_400_000) return `${p(d.getUTCHours())}:${p(d.getUTCMinutes())}`;
  if (spanMs < 400 * 86_400_000) {
    const m = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'][d.getUTCMonth()];
    return `${d.getUTCDate()} ${m}`;
  }
  return String(d.getUTCFullYear());
}

/** Grid, price axis, time axis. Repainted only when the viewport changes. */
export function drawGrid(
  ctx: CanvasRenderingContext2D, g: Geom, v: View, s: Series, tfMs: number,
) {
  ctx.fillStyle = THEME.bg;
  ctx.fillRect(0, 0, g.w, g.h);

  const range = v.pMax - v.pMin;
  const step = niceStep(range / 6);
  ctx.strokeStyle = THEME.grid;
  ctx.fillStyle = THEME.dim;
  ctx.font = '11px ui-monospace, SFMono-Regular, Menlo, monospace';
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  ctx.lineWidth = 1;

  ctx.beginPath();
  for (let p = Math.ceil(v.pMin / step) * step; p <= v.pMax; p += step) {
    const y = Math.round(priceToY(p, g, v)) + 0.5;
    ctx.moveTo(0, y);
    ctx.lineTo(g.plotW, y);
    ctx.fillText(fmtPrice(p, step), g.plotW + 8, y);
  }
  ctx.stroke();

  // time axis
  const spanMs = v.span * tfMs;
  const targetTicks = Math.max(3, Math.floor(g.plotW / 110));
  const rawStep = Math.max(1, Math.round(v.span / targetTicks));
  ctx.textAlign = 'center';
  ctx.textBaseline = 'top';
  ctx.beginPath();
  for (let i = Math.ceil(v.i0 / rawStep) * rawStep; i < v.i0 + v.span; i += rawStep) {
    if (i < 0 || i >= s.len) continue;
    const x = Math.round(idxToX(i, g, v)) + 0.5;
    ctx.moveTo(x, 0);
    ctx.lineTo(x, g.plotH + g.volH);
    ctx.fillText(fmtTime(s.t[i], spanMs), x, g.plotH + g.volH + 7);
  }
  ctx.stroke();

  ctx.strokeStyle = '#242833';
  ctx.beginPath();
  ctx.moveTo(g.plotW + 0.5, 0);
  ctx.lineTo(g.plotW + 0.5, g.h);
  ctx.moveTo(0, g.plotH + g.volH + 0.5);
  ctx.lineTo(g.w, g.plotH + g.volH + 0.5);
  ctx.stroke();
}

export function idxToX(i: number, g: Geom, v: View) {
  return ((i - v.i0) / v.span) * g.plotW;
}

export function xToIdx(x: number, g: Geom, v: View) {
  return v.i0 + (x / g.plotW) * v.span;
}

export function priceToY(p: number, g: Geom, v: View) {
  return g.plotH - ((p - v.pMin) / (v.pMax - v.pMin)) * g.plotH;
}

export function yToPrice(y: number, g: Geom, v: View) {
  return v.pMin + ((g.plotH - y) / g.plotH) * (v.pMax - v.pMin);
}

/**
 * Candles + volume.
 *
 * Two regimes. Zoomed in, one path per colour for the whole screen rather than
 * a fillRect per bar. Zoomed out past one bar per pixel, aggregate into pixel
 * columns first: drawing 100k subpaths costs hundreds of milliseconds no
 * matter how few pixels they land on, and no one can see them anyway.
 */
export function drawCandles(
  ctx: CanvasRenderingContext2D, g: Geom, v: View, s: Series,
) {
  ctx.clearRect(0, 0, g.w, g.h);
  const first = Math.max(0, Math.floor(v.i0));
  const last = Math.min(s.len - 1, Math.ceil(v.i0 + v.span));
  if (last < first) return;

  const bw = g.plotW / v.span;
  if (bw < 1.25) drawColumns(ctx, g, v, s, first, last);
  else drawBars(ctx, g, v, s, first, last, bw);
}

function drawBars(
  ctx: CanvasRenderingContext2D, g: Geom, v: View, s: Series,
  first: number, last: number, bw: number,
) {
  const body = Math.max(1, Math.min(bw * 0.72, 28));
  const half = body / 2;

  const upBodies = new Path2D();
  const downBodies = new Path2D();
  const upWicks = new Path2D();
  const downWicks = new Path2D();
  const upVol = new Path2D();
  const downVol = new Path2D();

  let vMax = 0;
  for (let i = first; i <= last; i++) if (s.v[i] > vMax) vMax = s.v[i];
  const volBase = g.plotH + g.volH;

  for (let i = first; i <= last; i++) {
    const x = idxToX(i, g, v);
    const o = s.o[i], c = s.c[i];
    const up = c >= o;
    const xw = Math.round(x) + 0.5;

    (up ? upWicks : downWicks).moveTo(xw, priceToY(s.h[i], g, v));
    (up ? upWicks : downWicks).lineTo(xw, priceToY(s.l[i], g, v));

    const yO = priceToY(o, g, v);
    const yC = priceToY(c, g, v);
    (up ? upBodies : downBodies).rect(
      x - half, Math.min(yO, yC), body, Math.max(1, Math.abs(yC - yO)),
    );

    if (vMax > 0 && g.volH > 0) {
      const vh = (s.v[i] / vMax) * (g.volH - 2);
      (up ? upVol : downVol).rect(x - half, volBase - vh, body, vh);
    }
  }

  paint(ctx, upWicks, downWicks, upBodies, downBodies, upVol, downVol, true);
}

/**
 * One pass over the visible bars, bucketed into pixel columns. The arithmetic
 * is linear in bar count but the path is linear in SCREEN WIDTH, which is what
 * actually costs.
 */
function drawColumns(
  ctx: CanvasRenderingContext2D, g: Geom, v: View, s: Series,
  first: number, last: number,
) {
  const upWicks = new Path2D();
  const downWicks = new Path2D();
  const upVol = new Path2D();
  const downVol = new Path2D();
  const volBase = g.plotH + g.volH;

  // First pass: per-column aggregates. Reused scratch would be nicer but these
  // are at most ~plotW entries, allocated once per repaint, not per bar.
  const cols = Math.max(1, Math.ceil(g.plotW));
  const cO = new Float64Array(cols);
  const cC = new Float64Array(cols);
  const cH = new Float64Array(cols).fill(-Infinity);
  const cL = new Float64Array(cols).fill(Infinity);
  const cV = new Float64Array(cols);
  const seen = new Uint8Array(cols);

  for (let i = first; i <= last; i++) {
    const x = idxToX(i, g, v);
    if (x < 0 || x >= cols) continue;
    const k = x | 0;
    if (!seen[k]) { seen[k] = 1; cO[k] = s.o[i]; }
    cC[k] = s.c[i];
    if (s.h[i] > cH[k]) cH[k] = s.h[i];
    if (s.l[i] < cL[k]) cL[k] = s.l[i];
    cV[k] += s.v[i];
  }

  let vMax = 0;
  for (let k = 0; k < cols; k++) if (cV[k] > vMax) vMax = cV[k];

  for (let k = 0; k < cols; k++) {
    if (!seen[k]) continue;
    const up = cC[k] >= cO[k];
    const x = k + 0.5;
    (up ? upWicks : downWicks).moveTo(x, priceToY(cH[k], g, v));
    (up ? upWicks : downWicks).lineTo(x, priceToY(cL[k], g, v));
    if (vMax > 0 && g.volH > 0) {
      const vh = (cV[k] / vMax) * (g.volH - 2);
      (up ? upVol : downVol).rect(k, volBase - vh, 1, vh);
    }
  }

  paint(ctx, upWicks, downWicks, null, null, upVol, downVol, false);
}

function paint(
  ctx: CanvasRenderingContext2D,
  upWicks: Path2D, downWicks: Path2D,
  upBodies: Path2D | null, downBodies: Path2D | null,
  upVol: Path2D, downVol: Path2D,
  bodies: boolean,
) {
  ctx.lineWidth = 1;
  ctx.strokeStyle = THEME.up;
  ctx.stroke(upWicks);
  ctx.strokeStyle = THEME.down;
  ctx.stroke(downWicks);

  if (bodies && upBodies && downBodies) {
    ctx.fillStyle = THEME.upFill;
    ctx.fill(upBodies);
    ctx.fillStyle = THEME.downFill;
    ctx.fill(downBodies);
  }

  ctx.globalAlpha = 0.35;
  ctx.fillStyle = THEME.up;
  ctx.fill(upVol);
  ctx.fillStyle = THEME.down;
  ctx.fill(downVol);
  ctx.globalAlpha = 1;
}

export interface Cross { x: number; y: number; on: boolean }

/** Last-price line, crosshair, axis labels. Cheap; repainted every frame. */
export function drawFx(
  ctx: CanvasRenderingContext2D, g: Geom, v: View, s: Series, cross: Cross, tfMs: number,
) {
  ctx.clearRect(0, 0, g.w, g.h);
  if (s.len === 0) return;

  // last price
  const last = s.c[s.len - 1];
  const prev = s.len > 1 ? s.c[s.len - 2] : last;
  const col = last >= prev ? THEME.up : THEME.down;
  const y = priceToY(last, g, v);
  if (y > -20 && y < g.plotH + 20) {
    ctx.strokeStyle = col;
    ctx.globalAlpha = 0.6;
    ctx.setLineDash([3, 3]);
    ctx.beginPath();
    ctx.moveTo(0, Math.round(y) + 0.5);
    ctx.lineTo(g.plotW, Math.round(y) + 0.5);
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.globalAlpha = 1;
    label(ctx, g.plotW + 2, y, fmtPrice(last, (v.pMax - v.pMin) / 100), col, '#06070a', 'left');
  }

  if (!cross.on) return;
  ctx.strokeStyle = '#4a5162';
  ctx.setLineDash([4, 4]);
  ctx.beginPath();
  ctx.moveTo(Math.round(cross.x) + 0.5, 0);
  ctx.lineTo(Math.round(cross.x) + 0.5, g.plotH + g.volH);
  ctx.moveTo(0, Math.round(cross.y) + 0.5);
  ctx.lineTo(g.plotW, Math.round(cross.y) + 0.5);
  ctx.stroke();
  ctx.setLineDash([]);

  const p = yToPrice(cross.y, g, v);
  label(ctx, g.plotW + 2, cross.y, fmtPrice(p, (v.pMax - v.pMin) / 100), '#2b3040', THEME.text, 'left');

  const i = Math.round(xToIdx(cross.x, g, v));
  if (i >= 0 && i < s.len) {
    label(ctx, cross.x, g.plotH + g.volH + 10, fmtTime(s.t[i], v.span * tfMs), '#2b3040', THEME.text, 'center');
  }
}

function label(
  ctx: CanvasRenderingContext2D, x: number, y: number, text: string,
  bg: string, fg: string, align: 'left' | 'center',
) {
  ctx.font = '11px ui-monospace, SFMono-Regular, Menlo, monospace';
  const w = ctx.measureText(text).width + 10;
  const h = 16;
  const rx = align === 'center' ? x - w / 2 : x;
  const ry = align === 'center' ? y : y - h / 2;
  ctx.fillStyle = bg;
  ctx.fillRect(rx, ry, w, h);
  ctx.fillStyle = fg;
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  ctx.fillText(text, rx + 5, ry + h / 2);
}
