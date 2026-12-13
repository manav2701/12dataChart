/** Painting and hit-testing for the person's own drawings. */
import type { Series } from '../series';
import {
  Drawing, FIB_RATIOS, XY, distTo, segments, tToIdx,
} from '../drawings';
import { Geom, THEME, View, fmtPrice, idxToX, priceToY } from './layers';

const HIT_PX = 7;

function project(d: Drawing, g: Geom, v: View, s: Series, tfMs: number): [XY, XY] {
  const at = (p: Drawing['a']): XY => ({
    x: idxToX(tToIdx(p.t, s, tfMs), g, v),
    y: priceToY(p.p, g, v),
  });
  return [at(d.a), at(d.b)];
}

/** The topmost drawing under the pointer, or null. */
export function hitDrawing(
  list: Drawing[], x: number, y: number,
  g: Geom, v: View, s: Series, tfMs: number,
): Drawing | null {
  for (let i = list.length - 1; i >= 0; i--) {
    const [a, b] = project(list[i], g, v, s, tfMs);
    if (distTo(list[i].kind, a, b, g.plotW, g.plotH, x, y) <= HIT_PX) return list[i];
  }
  return null;
}

export function drawDrawings(
  ctx: CanvasRenderingContext2D, g: Geom, v: View, s: Series, tfMs: number,
  list: Drawing[], draft: Drawing | null,
) {
  if (s.len === 0 || (!list.length && !draft)) return;
  ctx.save();
  ctx.beginPath();
  ctx.rect(0, 0, g.plotW, g.plotH);
  ctx.clip();
  for (const d of list) paint(ctx, g, v, s, tfMs, d);
  if (draft) paint(ctx, g, v, s, tfMs, draft);
  ctx.restore();

  // Price tags live in the axis gutter, outside the clip.
  const step = (v.pMax - v.pMin) / 100;
  for (const d of list) {
    if (d.kind !== 'hline' && d.kind !== 'hray' && d.kind !== 'cross') continue;
    const y = priceToY(d.a.p, g, v);
    if (y < 0 || y > g.plotH) continue;
    text(ctx, g.plotW + 2, y, fmtPrice(d.a.p, step), THEME.accent, THEME.tagInk);
  }
}

function paint(
  ctx: CanvasRenderingContext2D, g: Geom, v: View, s: Series, tfMs: number, d: Drawing,
) {
  const [a, b] = project(d, g, v, s, tfMs);
  const rise = d.b.p - d.a.p;
  const col =
    d.kind === 'measure' ? (rise >= 0 ? THEME.up : THEME.down) : THEME.accent;

  // Fills first, so the edges sit on top of them.
  if (d.kind === 'rect' || d.kind === 'measure' || d.kind === 'ellipse') {
    ctx.fillStyle = col;
    ctx.globalAlpha = 0.1;
    ctx.beginPath();
    if (d.kind === 'ellipse') {
      ctx.ellipse(
        (a.x + b.x) / 2, (a.y + b.y) / 2,
        Math.abs(b.x - a.x) / 2, Math.abs(b.y - a.y) / 2, 0, 0, Math.PI * 2,
      );
    } else {
      ctx.rect(Math.min(a.x, b.x), Math.min(a.y, b.y), Math.abs(b.x - a.x), Math.abs(b.y - a.y));
    }
    ctx.fill();
    ctx.globalAlpha = 1;
  }

  if (d.kind === 'marker') {
    ctx.fillStyle = col;
    ctx.strokeStyle = THEME.bg;
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.arc(a.x, a.y, 5, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
    ctx.lineWidth = 1;
    return;
  }

  if (d.kind === 'note') {
    ctx.fillStyle = col;
    ctx.beginPath();
    ctx.arc(a.x, a.y, 3, 0, Math.PI * 2);
    ctx.fill();
    text(ctx, a.x + 8, a.y, d.text || 'note', THEME.elev, THEME.text);
    return;
  }

  ctx.strokeStyle = col;
  ctx.lineWidth = d.kind === 'fib' ? 1 : 1.5;
  ctx.beginPath();
  for (const [x1, y1, x2, y2] of segments(d.kind, a, b, g.plotW, g.plotH)) {
    ctx.moveTo(x1, y1);
    ctx.lineTo(x2, y2);
  }
  ctx.stroke();
  ctx.lineWidth = 1;

  if (d.kind === 'fib') {
    for (const r of FIB_RATIOS) {
      const y = a.y + (b.y - a.y) * r;
      text(ctx, 4, y - 9, `${r}  ${fmtPrice(d.a.p + rise * r, (v.pMax - v.pMin) / 100)}`,
        THEME.elev, col);
    }
  }

  if (d.kind === 'measure') {
    const pct = d.a.p ? (rise / d.a.p) * 100 : 0;
    const bars = Math.round(tToIdx(d.b.t, s, tfMs) - tToIdx(d.a.t, s, tfMs));
    const label =
      `${rise >= 0 ? '+' : ''}${fmtPrice(rise, Math.abs(rise) >= 1 ? 1 : 0.01)}` +
      `  ${pct >= 0 ? '+' : ''}${pct.toFixed(2)}%  ${bars} bars`;
    text(ctx, Math.min(a.x, b.x) + 4, Math.max(a.y, b.y) + 11, label, col, THEME.tagInk);
  }
}

function text(
  ctx: CanvasRenderingContext2D, x: number, y: number, s: string, bg: string, fg: string,
) {
  ctx.font = '11px ui-monospace, SFMono-Regular, Menlo, monospace';
  ctx.fillStyle = bg;
  ctx.fillRect(x, y - 8, ctx.measureText(s).width + 10, 16);
  ctx.fillStyle = fg;
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  ctx.fillText(s, x + 5, y);
}
