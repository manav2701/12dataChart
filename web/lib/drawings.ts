/**
 * Drawings a person puts on the chart: what they are and where they are.
 *
 * No canvas here. A drawing is stored in time and price, never in pixels,
 * so it stays on its bars through pan, zoom, a timeframe switch and a
 * reload. The one geometry function below turns a drawing into screen
 * segments, and both the painter and the eraser use it -- what you can see
 * is exactly what you can hit.
 */
import type { Series } from './series';

export const DRAW_KINDS = [
  'trend', 'ray', 'extended', 'arrow',
  'hline', 'hray', 'vline', 'cross',
  'rect', 'ellipse', 'fib', 'measure',
  'marker', 'note',
] as const;

export type DrawKind = (typeof DRAW_KINDS)[number];
export type Tool = DrawKind | 'cursor' | 'eraser';

export const DRAW_LABEL: Record<DrawKind, string> = {
  trend: 'Trend line',
  ray: 'Ray',
  extended: 'Extended line',
  arrow: 'Arrow',
  hline: 'Horizontal line',
  hray: 'Horizontal ray',
  vline: 'Vertical line',
  cross: 'Cross line',
  rect: 'Rectangle',
  ellipse: 'Ellipse',
  fib: 'Fibonacci retracement',
  measure: 'Measure',
  marker: 'Marker',
  note: 'Text note',
};

const ONE_POINT: DrawKind[] = ['hline', 'hray', 'vline', 'cross', 'marker', 'note'];

export function pointsNeeded(k: DrawKind): 1 | 2 {
  return ONE_POINT.includes(k) ? 1 : 2;
}

/** A point in the market's own units. */
export interface Pt { t: number; p: number }

export interface Drawing {
  id: number;
  kind: DrawKind;
  a: Pt;
  /** Equal to `a` for one-point kinds. */
  b: Pt;
  text?: string;
}

/**
 * Time to fractional bar index. Outside the data it extrapolates at the
 * timeframe's width, which is what lets a line run into the future.
 */
export function tToIdx(t: number, s: Series, tfMs: number): number {
  const n = s.len;
  if (t <= s.t[0]) return (t - s.t[0]) / tfMs;
  if (t >= s.t[n - 1]) return n - 1 + (t - s.t[n - 1]) / tfMs;
  const i = s.indexAt(t);
  return i + (t - s.t[i]) / (s.t[i + 1] - s.t[i]);
}

/** The inverse of tToIdx. */
export function idxToT(i: number, s: Series, tfMs: number): number {
  const n = s.len;
  if (i <= 0) return s.t[0] + i * tfMs;
  if (i >= n - 1) return s.t[n - 1] + (i - (n - 1)) * tfMs;
  const k = Math.floor(i);
  return s.t[k] + (i - k) * (s.t[k + 1] - s.t[k]);
}

export const FIB_RATIOS = [0, 0.236, 0.382, 0.5, 0.618, 0.786, 1];

export interface XY { x: number; y: number }
export type Seg = [number, number, number, number];

/**
 * The line work of a drawing, in pixels. `w` and `h` are the price pane.
 */
export function segments(kind: DrawKind, a: XY, b: XY, w: number, h: number): Seg[] {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  // Long enough to leave any pane from any anchor near it.
  const far = (w + h) * 4;
  const len = Math.hypot(dx, dy) || 1;
  const ux = dx / len;
  const uy = dy / len;

  switch (kind) {
    case 'trend':
      return [[a.x, a.y, b.x, b.y]];
    case 'arrow': {
      const head = Math.min(11, len);
      const barb = (turn: number): Seg => {
        const ang = Math.atan2(dy, dx) + Math.PI + turn;
        return [b.x, b.y, b.x + head * Math.cos(ang), b.y + head * Math.sin(ang)];
      };
      return [[a.x, a.y, b.x, b.y], barb(0.45), barb(-0.45)];
    }
    case 'ray':
      return [[a.x, a.y, a.x + ux * far, a.y + uy * far]];
    case 'extended':
      return [[a.x - ux * far, a.y - uy * far, a.x + ux * far, a.y + uy * far]];
    case 'hline':
      return [[0, a.y, w, a.y]];
    case 'hray':
      return [[a.x, a.y, Math.max(a.x, w), a.y]];
    case 'vline':
      return [[a.x, 0, a.x, h]];
    case 'cross':
      return [[0, a.y, w, a.y], [a.x, 0, a.x, h]];
    case 'rect':
    case 'measure':
      return [
        [a.x, a.y, b.x, a.y], [b.x, a.y, b.x, b.y],
        [b.x, b.y, a.x, b.y], [a.x, b.y, a.x, a.y],
      ];
    case 'ellipse': {
      // Inscribed in the dragged box.
      const cx = (a.x + b.x) / 2;
      const cy = (a.y + b.y) / 2;
      const at = (k: number): XY => ({
        x: cx + (dx / 2) * Math.cos((k / 48) * Math.PI * 2),
        y: cy + (dy / 2) * Math.sin((k / 48) * Math.PI * 2),
      });
      return Array.from({ length: 48 }, (_, k): Seg => {
        const p = at(k);
        const q = at(k + 1);
        return [p.x, p.y, q.x, q.y];
      });
    }
    case 'fib':
      return FIB_RATIOS.map((r): Seg => [0, a.y + dy * r, w, a.y + dy * r]);
    case 'marker':
    case 'note':
      return [[a.x, a.y, a.x, a.y]];
  }
}

export function distToSeg(px: number, py: number, [x1, y1, x2, y2]: Seg): number {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const l2 = dx * dx + dy * dy;
  const k = l2 ? Math.max(0, Math.min(1, ((px - x1) * dx + (py - y1) * dy) / l2)) : 0;
  return Math.hypot(px - x1 - k * dx, py - y1 - k * dy);
}

/** How far a pixel is from a drawing's ink. */
export function distTo(
  kind: DrawKind, a: XY, b: XY, w: number, h: number, px: number, py: number,
): number {
  return Math.min(...segments(kind, a, b, w, h).map((s) => distToSeg(px, py, s)));
}
