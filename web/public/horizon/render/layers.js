import { drawCandleBodies, drawLineish, drawOHLC } from './styles.js';
import { coneAlpha } from '../theme.js';
/**
 * The live palette, filled from CSS by `applyPalette`.
 *
 * Mutated in place rather than reassigned so that every module which
 * imported it keeps pointing at the same object. The starting values are
 * the dark theme's, and exist only so the first frame has something to draw
 * with if it beats `applyPalette` to the canvas.
 */
export const THEME = {
    bg: '#06070b', panel: '#0b0d13', elev: '#151822', line: '#1e2230', grid: '#121520',
    text: '#fbfcff', dim: '#8a90a0', faint: '#565c6b',
    up: '#efe6f0', down: '#b4608f',
    accent: '#c087aa', accentDim: '#7a5269', accentSoft: '#d9afc9',
    cone: '#7e9ee4', coneMed: '#c3d0ef', coneFill: '96, 126, 214',
    tagInk: '#06070a', cross: '#2b3040', future: '#4a5162',
    inds: ['#7e9ee4', '#d4a373', '#9b8fc4', '#6fb3a8', '#c087aa', '#8fa86b'],
};
/** Copy a palette into THEME, keeping the identity every module holds. */
export function applyPalette(p) {
    Object.assign(THEME, p);
}
/** Y of the bottom of the last pane: everything above the time axis. */
export function bottomY(g) {
    return g.plotH + g.volH + g.oscH;
}
/** Top of the oscillator pane. */
export function oscTop(g) {
    return g.plotH + g.volH;
}
export function niceStep(raw) {
    if (!isFinite(raw) || raw <= 0)
        return 1;
    const mag = Math.pow(10, Math.floor(Math.log10(raw)));
    const n = raw / mag;
    const step = n <= 1 ? 1 : n <= 2 ? 2 : n <= 2.5 ? 2.5 : n <= 5 ? 5 : 10;
    return step * mag;
}
export function fmtPrice(p, step = 0) {
    const dp = step >= 100 ? 0 : step >= 1 ? 2 : step >= 0.01 ? 4 : 6;
    return p.toLocaleString('en-US', { minimumFractionDigits: dp, maximumFractionDigits: dp });
}
/**
 * Axis labels on the viewer's own clock, not UTC.
 *
 * A chart that says 09:37 while the person reading it has 13:37 on their
 * wrist cannot be talked to: they ask for a line "from 9:37", the server
 * resolves it somewhere else, and the drawing lands hours away with
 * nothing on screen to explain it. The axis, the replay clock and the
 * words people say are now one clock, and it is the local one.
 */
export function fmtTime(ms, spanMs) {
    const d = new Date(ms);
    const p = (n) => String(n).padStart(2, '0');
    if (spanMs < 2 * 86_400_000)
        return `${p(d.getHours())}:${p(d.getMinutes())}`;
    if (spanMs < 400 * 86_400_000) {
        const m = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][d.getMonth()];
        return `${d.getDate()} ${m}`;
    }
    return String(d.getFullYear());
}
/** Grid, price axis, time axis. Repainted only when the viewport changes. */
export function drawGrid(ctx, g, v, s, tfMs) {
    ctx.fillStyle = THEME.bg;
    ctx.fillRect(0, 0, g.w, g.h);
    const range = v.pMax - v.pMin;
    const step = niceStep(range / 6);
    ctx.strokeStyle = THEME.grid;
    ctx.fillStyle = THEME.dim;
    ctx.font = '11px var(--font-mono, ui-monospace), SFMono-Regular, Menlo, monospace';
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
        if (i < 0)
            continue;
        // Past the last bar the axis is extrapolated, so the forecast region
        // reads as time rather than as blank space. Dimmed, because those
        // timestamps have not happened.
        const future = i >= s.len;
        const t = future ? s.t[s.len - 1] + (i - (s.len - 1)) * tfMs : s.t[i];
        if (!isFinite(t))
            continue;
        const x = Math.round(idxToX(i, g, v)) + 0.5;
        if (!future) {
            ctx.moveTo(x, 0);
            ctx.lineTo(x, bottomY(g));
        }
        ctx.fillStyle = future ? THEME.future : THEME.dim;
        ctx.fillText(fmtTime(t, spanMs), x, bottomY(g) + 7);
    }
    ctx.fillStyle = THEME.dim;
    ctx.stroke();
    ctx.strokeStyle = THEME.line;
    ctx.beginPath();
    ctx.moveTo(g.plotW + 0.5, 0);
    ctx.lineTo(g.plotW + 0.5, g.h);
    ctx.moveTo(0, bottomY(g) + 0.5);
    ctx.lineTo(g.w, bottomY(g) + 0.5);
    // Pane separators, so the oscillator reads as its own chart rather than as
    // something floating over the volume.
    ctx.moveTo(0, g.plotH + 0.5);
    ctx.lineTo(g.plotW, g.plotH + 0.5);
    if (g.oscH > 0) {
        ctx.moveTo(0, oscTop(g) + 0.5);
        ctx.lineTo(g.plotW, oscTop(g) + 0.5);
    }
    ctx.stroke();
}
export function idxToX(i, g, v) {
    return ((i - v.i0) / v.span) * g.plotW;
}
export function xToIdx(x, g, v) {
    return v.i0 + (x / g.plotW) * v.span;
}
export function priceToY(p, g, v) {
    return g.plotH - ((p - v.pMin) / (v.pMax - v.pMin)) * g.plotH;
}
export function yToPrice(y, g, v) {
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
/**
 * Candles only. The caller clears the layer — see `clearMain`.
 *
 * This used to clear it itself, which was fine while it was the first thing
 * drawn on that canvas and became a silent bug the moment it was not.
 */
export function drawCandles(ctx, g, v, s, type = 'candlestick') {
    const first = Math.max(0, Math.floor(v.i0));
    const last = Math.min(s.len - 1, Math.ceil(v.i0 + v.span));
    if (last < first)
        return;
    const bw = g.plotW / v.span;
    // The line family has no width to lose, so it stays itself however far
    // you zoom out.
    if (type === 'line' || type === 'stepLine' || type === 'area' || type === 'baseline') {
        drawLineish(ctx, g, v, s, first, last, type);
        return;
    }
    // Below about a pixel and a quarter per bar there is no room for a body,
    // and drawing one per bar costs time to produce a smear. Everything
    // shape-based collapses to the same pixel-column aggregate.
    if (bw < 1.25) {
        drawColumns(ctx, g, v, s, first, last);
        return;
    }
    if (type === 'bar') {
        drawOHLC(ctx, g, v, s, first, last, bw);
        return;
    }
    drawCandleBodies(ctx, g, v, s, first, last, bw, type === 'hollowCandle', type === 'heikinAshi');
    drawVolume(ctx, g, v, s, first, last, bw);
}
/** Volume lives under the price plot and is the same for every chart type. */
function drawVolume(ctx, g, v, s, first, last, bw) {
    if (g.volH <= 0)
        return;
    let vMax = 0;
    for (let i = first; i <= last; i++)
        if (s.v[i] > vMax)
            vMax = s.v[i];
    if (vMax <= 0)
        return;
    const body = Math.max(1, Math.min(bw * 0.72, 28));
    const half = body / 2;
    const base = g.plotH + g.volH;
    const up = new Path2D(), down = new Path2D();
    for (let i = first; i <= last; i++) {
        const x = idxToX(i, g, v);
        const vh = (s.v[i] / vMax) * (g.volH - 2);
        (s.c[i] >= s.o[i] ? up : down).rect(x - half, base - vh, body, vh);
    }
    ctx.globalAlpha = 0.5;
    ctx.fillStyle = THEME.up;
    ctx.fill(up);
    ctx.fillStyle = THEME.down;
    ctx.fill(down);
    ctx.globalAlpha = 1;
}
function drawBars(ctx, g, v, s, first, last, bw) {
    const body = Math.max(1, Math.min(bw * 0.72, 28));
    const half = body / 2;
    const upBodies = new Path2D();
    const downBodies = new Path2D();
    const upWicks = new Path2D();
    const downWicks = new Path2D();
    const upVol = new Path2D();
    const downVol = new Path2D();
    let vMax = 0;
    for (let i = first; i <= last; i++)
        if (s.v[i] > vMax)
            vMax = s.v[i];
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
        (up ? upBodies : downBodies).rect(x - half, Math.min(yO, yC), body, Math.max(1, Math.abs(yC - yO)));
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
function drawColumns(ctx, g, v, s, first, last) {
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
        if (x < 0 || x >= cols)
            continue;
        const k = x | 0;
        if (!seen[k]) {
            seen[k] = 1;
            cO[k] = s.o[i];
        }
        cC[k] = s.c[i];
        if (s.h[i] > cH[k])
            cH[k] = s.h[i];
        if (s.l[i] < cL[k])
            cL[k] = s.l[i];
        cV[k] += s.v[i];
    }
    let vMax = 0;
    for (let k = 0; k < cols; k++)
        if (cV[k] > vMax)
            vMax = cV[k];
    for (let k = 0; k < cols; k++) {
        if (!seen[k])
            continue;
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
function paint(ctx, upWicks, downWicks, upBodies, downBodies, upVol, downVol, bodies) {
    ctx.lineWidth = 1;
    ctx.strokeStyle = THEME.up;
    ctx.stroke(upWicks);
    ctx.strokeStyle = THEME.down;
    ctx.stroke(downWicks);
    if (bodies && upBodies && downBodies) {
        ctx.fillStyle = THEME.up;
        ctx.fill(upBodies);
        ctx.fillStyle = THEME.down;
        ctx.fill(downBodies);
    }
    ctx.globalAlpha = 0.35;
    ctx.fillStyle = THEME.up;
    ctx.fill(upVol);
    ctx.fillStyle = THEME.down;
    ctx.fill(downVol);
    ctx.globalAlpha = 1;
}
/** Last-price line, crosshair, axis labels. Cheap; repainted every frame. */
export function drawFx(ctx, g, v, s, cross, tfMs) {
    ctx.clearRect(0, 0, g.w, g.h);
    if (s.len === 0)
        return;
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
        label(ctx, g.plotW + 2, y, fmtPrice(last, (v.pMax - v.pMin) / 100), col, THEME.tagInk, 'left');
    }
    if (!cross.on)
        return;
    ctx.strokeStyle = THEME.future;
    ctx.setLineDash([4, 4]);
    ctx.beginPath();
    ctx.moveTo(Math.round(cross.x) + 0.5, 0);
    ctx.lineTo(Math.round(cross.x) + 0.5, bottomY(g));
    ctx.moveTo(0, Math.round(cross.y) + 0.5);
    ctx.lineTo(g.plotW, Math.round(cross.y) + 0.5);
    ctx.stroke();
    ctx.setLineDash([]);
    const p = yToPrice(cross.y, g, v);
    label(ctx, g.plotW + 2, cross.y, fmtPrice(p, (v.pMax - v.pMin) / 100), THEME.cross, THEME.text, 'left');
    const i = Math.round(xToIdx(cross.x, g, v));
    if (i >= 0 && i < s.len) {
        label(ctx, cross.x, bottomY(g) + 10, fmtTime(s.t[i], v.span * tfMs), THEME.cross, THEME.text, 'center');
    }
}
function label(ctx, x, y, text, bg, fg, align) {
    ctx.font = '11px var(--font-mono, ui-monospace), SFMono-Regular, Menlo, monospace';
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
// ---------------------------------------------------------------------------
// Indicator overlays
// ---------------------------------------------------------------------------
/**
 * Indicator lines, drawn with the same pixel-column discipline as the
 * candles: at 100,000 visible bars a naive polyline is 100,000 `lineTo`
 * calls per repaint, which is the same stall the candles hit. Past one bar
 * per pixel we keep one point per column, which is all the screen can show.
 *
 * NaN is "no value here" — the pen lifts rather than drawing a line to zero.
 */
export function drawOverlays(ctx, g, v, s, lines) {
    if (!lines.length || s.len === 0)
        return;
    const first = Math.max(0, Math.floor(v.i0));
    const last = Math.min(s.len - 1, Math.ceil(v.i0 + v.span));
    if (last < first)
        return;
    const price = lines.filter((l) => l.pane === 'price');
    const osc = lines.filter((l) => l.pane === 'osc');
    // --- price pane -------------------------------------------------------
    // Bollinger fill first, so the lines sit on top of it.
    for (const l of price) {
        if (!l.fillTo)
            continue;
        const other = price.find((o) => o.id === l.fillTo);
        if (!other)
            continue;
        fillBetween(ctx, g, v, l, other, first, last, (p) => priceToY(p, g, v));
    }
    for (const l of price) {
        strokeLine(ctx, g, v, l, first, last, (p) => priceToY(p, g, v), l.color);
    }
    // --- oscillator panes -------------------------------------------------
    // One band per indicator, stacked. Each scales to itself.
    if (!osc.length || g.oscH <= 0)
        return;
    const keys = [];
    for (const l of osc)
        if (!keys.includes(l.paneKey))
            keys.push(l.paneKey);
    const bandH = g.oscH / keys.length;
    ctx.font = '10px var(--font-mono, ui-monospace), SFMono-Regular, Menlo, monospace';
    keys.forEach((key, bi) => {
        const band = osc.filter((l) => l.paneKey === key);
        const top = oscTop(g) + bi * bandH;
        const bot = top + bandH;
        // RSI gets a fixed 0-100 so its 30/70 guides mean what they always mean.
        // Everything else is scaled to the visible slice, because an ATR in
        // dollars has no canonical range.
        const isRsi = key.startsWith('rsi');
        let lo = Infinity;
        let hi = -Infinity;
        if (isRsi) {
            lo = 0;
            hi = 100;
        }
        else {
            // Sample rather than scan: at 100,000 visible bars an exhaustive
            // min/max per line per repaint was the single most expensive thing in
            // this function, and the pane is a thousand pixels wide.
            const sstep = Math.max(1, Math.floor((last - first + 1) / 1500));
            for (const l of band) {
                for (let i = first; i <= last; i += sstep) {
                    const y = l.buf[i];
                    if (!isFinite(y))
                        continue;
                    if (y < lo)
                        lo = y;
                    if (y > hi)
                        hi = y;
                }
            }
            if (!isFinite(lo) || hi - lo < 1e-12) {
                lo = -1;
                hi = 1;
            }
            const pad = (hi - lo) * 0.12;
            lo -= pad;
            hi += pad;
        }
        const oy = (val) => bot - ((val - lo) / (hi - lo)) * bandH;
        ctx.save();
        ctx.beginPath();
        ctx.rect(0, top, g.plotW, bandH);
        ctx.clip();
        ctx.strokeStyle = THEME.grid;
        ctx.lineWidth = 1;
        ctx.beginPath();
        for (const gl of isRsi ? [30, 70] : lo < 0 && hi > 0 ? [0] : []) {
            const y = Math.round(oy(gl)) + 0.5;
            ctx.moveTo(0, y);
            ctx.lineTo(g.plotW, y);
        }
        ctx.stroke();
        for (const l of band) {
            if (l.hist)
                histogram(ctx, g, v, l, first, last, oy, oy(Math.max(lo, Math.min(hi, 0))));
            else
                strokeLine(ctx, g, v, l, first, last, oy, l.color);
        }
        ctx.restore();
        // Band separator and scale, in the axis gutter.
        if (bi > 0) {
            ctx.strokeStyle = THEME.grid;
            ctx.beginPath();
            ctx.moveTo(0, Math.round(top) + 0.5);
            ctx.lineTo(g.plotW, Math.round(top) + 0.5);
            ctx.stroke();
        }
        ctx.fillStyle = THEME.dim;
        ctx.textAlign = 'left';
        ctx.textBaseline = 'middle';
        ctx.fillText(fmtPrice(hi, (hi - lo) / 100), g.plotW + 8, top + 7);
        ctx.fillText(fmtPrice(lo, (hi - lo) / 100), g.plotW + 8, bot - 7);
        // Which indicator this band is, drawn inside it rather than in a legend
        // somewhere else on the page.
        const name = band.find((l) => l.label)?.label ?? key.toUpperCase();
        ctx.fillStyle = band[0]?.color ?? THEME.dim;
        ctx.fillText(name, 6, top + 9);
    });
}
/** Shared by both panes: one point per bar, or one per pixel column. */
function strokeLine(ctx, g, v, l, first, last, toY, color) {
    const step = Math.max(1, Math.floor((last - first + 1) / Math.max(1, g.plotW)));
    ctx.beginPath();
    let pen = false;
    for (let i = first; i <= last; i += step) {
        const val = l.buf[i];
        if (!isFinite(val)) {
            pen = false;
            continue;
        }
        const x = idxToX(i, g, v);
        const y = toY(val);
        if (pen)
            ctx.lineTo(x, y);
        else {
            ctx.moveTo(x, y);
            pen = true;
        }
    }
    // Always finish on the newest bar, so the line reaches the right edge even
    // when `step` skipped over it.
    const endVal = l.buf[last];
    if (pen && isFinite(endVal))
        ctx.lineTo(idxToX(last, g, v), toY(endVal));
    ctx.strokeStyle = color;
    ctx.lineWidth = 1.4;
    ctx.lineJoin = 'round';
    ctx.stroke();
    ctx.lineWidth = 1;
}
function fillBetween(ctx, g, v, a, b, first, last, toY) {
    const step = Math.max(1, Math.floor((last - first + 1) / Math.max(1, g.plotW)));
    ctx.beginPath();
    let started = false;
    for (let i = first; i <= last; i += step) {
        if (!isFinite(a.buf[i]) || !isFinite(b.buf[i]))
            continue;
        const x = idxToX(i, g, v);
        if (started)
            ctx.lineTo(x, toY(a.buf[i]));
        else {
            ctx.moveTo(x, toY(a.buf[i]));
            started = true;
        }
    }
    if (!started)
        return;
    for (let i = last; i >= first; i -= step) {
        if (!isFinite(b.buf[i]))
            continue;
        ctx.lineTo(idxToX(i, g, v), toY(b.buf[i]));
    }
    ctx.closePath();
    ctx.fillStyle = a.color;
    ctx.globalAlpha = 0.07;
    ctx.fill();
    ctx.globalAlpha = 1;
}
function histogram(ctx, g, v, l, first, last, toY, zeroY) {
    const bw = g.plotW / v.span;
    const w = Math.max(1, Math.min(bw * 0.7, 10));
    const up = new Path2D();
    const down = new Path2D();
    const step = Math.max(1, Math.floor((last - first + 1) / Math.max(1, g.plotW)));
    for (let i = first; i <= last; i += step) {
        const val = l.buf[i];
        if (!isFinite(val))
            continue;
        const y = toY(val);
        const x = idxToX(i, g, v) - w / 2;
        (val >= 0 ? up : down).rect(x, Math.min(y, zeroY), w, Math.max(1, Math.abs(y - zeroY)));
    }
    ctx.globalAlpha = 0.5;
    ctx.fillStyle = THEME.up;
    ctx.fill(up);
    ctx.fillStyle = THEME.down;
    ctx.fill(down);
    ctx.globalAlpha = 1;
}
/** The ratios everyone draws, and no others: a fib with twelve lines on it
 *  is a net, and a net catches everything. */
const FIBS = [0, 0.236, 0.382, 0.5, 0.618, 0.786, 1];
const TONE = {
    bull: THEME.up,
    bear: THEME.down,
    info: THEME.accent,
};
/**
 * What an agent drew, on the chart the human is watching.
 *
 * On the fx canvas with the crosshair, because there are tens of these rather
 * than tens of thousands and they should move with the pointer, not wait for
 * a data repaint. Positioned by timestamp, so a mark stays on its bar through
 * every zoom and pan.
 */
export function drawAnnos(ctx, g, v, s, annos, hover) {
    if (!annos.length || s.len === 0)
        return;
    const tLeft = s.t[Math.max(0, Math.min(s.len - 1, Math.floor(v.i0)))];
    const tRight = s.t[Math.max(0, Math.min(s.len - 1, Math.ceil(v.i0 + v.span)))];
    ctx.font = '11px var(--font-sans, system-ui), -apple-system, sans-serif';
    let hovered = null;
    for (const a of annos) {
        const col = TONE[a.tone] ?? THEME.accent;
        const x = idxToX(s.indexAt(a.t), g, v);
        const y = priceToY(a.price, g, v);
        if (a.shape === 'level') {
            // A level spans the whole view, so it is visible whatever the pan.
            if (y < -10 || y > g.plotH + 10)
                continue;
            ctx.strokeStyle = col;
            ctx.globalAlpha = 0.75;
            ctx.setLineDash([6, 4]);
            ctx.beginPath();
            ctx.moveTo(0, Math.round(y) + 0.5);
            ctx.lineTo(g.plotW, Math.round(y) + 0.5);
            ctx.stroke();
            ctx.setLineDash([]);
            ctx.globalAlpha = 1;
            tag(ctx, 6, y - 9, a, col, g);
            continue;
        }
        // Everything else is anchored in time: skip what is off screen, but only
        // after the level case, which is never off screen horizontally.
        if (a.t2 == null && (a.t < tLeft || a.t > tRight))
            continue;
        if (a.t2 != null && (a.t2 < tLeft || a.t > tRight))
            continue;
        if ((a.shape === 'zone' || a.shape === 'trend' || a.shape === 'fib' || a.shape === 'ray')
            && a.t2 != null && a.price2 != null) {
            const x2 = idxToX(s.indexAt(a.t2), g, v);
            const y2 = priceToY(a.price2, g, v);
            if (a.shape === 'fib') {
                // Retracement levels between the two anchors. Drawn across the
                // full width rather than between the anchors, because the levels
                // are what price is being watched against later -- a fib that
                // stops where you drew it tells you nothing about tomorrow.
                ctx.font = '10px var(--font-sans, system-ui), -apple-system, sans-serif';
                ctx.textAlign = 'left';
                ctx.textBaseline = 'middle';
                for (const r of FIBS) {
                    const yr = y + (y2 - y) * r;
                    if (yr < -10 || yr > g.plotH + 10)
                        continue;
                    ctx.strokeStyle = col;
                    ctx.globalAlpha = r === 0 || r === 1 ? 0.8 : 0.45;
                    ctx.setLineDash(r === 0 || r === 1 ? [] : [5, 4]);
                    ctx.beginPath();
                    ctx.moveTo(0, Math.round(yr) + 0.5);
                    ctx.lineTo(g.plotW, Math.round(yr) + 0.5);
                    ctx.stroke();
                    ctx.setLineDash([]);
                    ctx.globalAlpha = 0.9;
                    ctx.fillStyle = col;
                    ctx.fillText(r.toFixed(3).replace(/0+$/, '').replace(/\.$/, ''), 4, yr - 7);
                    ctx.globalAlpha = 1;
                }
                tag(ctx, Math.min(x, x2), Math.min(y, y2) - 9, a, col, g);
                continue;
            }
            if (a.shape === 'ray') {
                // Same line as a trend, extended to the right edge instead of
                // stopping at the second anchor.
                const dx = x2 - x;
                const k = dx === 0 ? 0 : (g.plotW - x) / dx;
                ctx.strokeStyle = col;
                ctx.lineWidth = 1.6;
                ctx.beginPath();
                ctx.moveTo(x, y);
                ctx.lineTo(dx === 0 ? x2 : g.plotW, dx === 0 ? y2 : y + (y2 - y) * k);
                ctx.stroke();
                ctx.lineWidth = 1;
                tag(ctx, x, y - 9, a, col, g);
                continue;
            }
            if (a.shape === 'zone') {
                ctx.fillStyle = col;
                ctx.globalAlpha = 0.1;
                ctx.fillRect(Math.min(x, x2), Math.min(y, y2), Math.abs(x2 - x), Math.abs(y2 - y));
                ctx.globalAlpha = 0.5;
                ctx.strokeStyle = col;
                ctx.strokeRect(Math.min(x, x2), Math.min(y, y2), Math.abs(x2 - x), Math.abs(y2 - y));
                ctx.globalAlpha = 1;
            }
            else {
                ctx.strokeStyle = col;
                ctx.lineWidth = 1.6;
                ctx.beginPath();
                ctx.moveTo(x, y);
                ctx.lineTo(x2, y2);
                ctx.stroke();
                ctx.lineWidth = 1;
            }
            tag(ctx, Math.min(x, x2), Math.min(y, y2) - 9, a, col, g);
            continue;
        }
        // marker / note
        if (a.shape === 'marker') {
            ctx.fillStyle = col;
            ctx.beginPath();
            ctx.arc(x, y, 4.5, 0, Math.PI * 2);
            ctx.fill();
            ctx.strokeStyle = THEME.bg;
            ctx.lineWidth = 1.5;
            ctx.stroke();
            ctx.lineWidth = 1;
        }
        tag(ctx, x + 8, y - 9, a, col, g);
        // Generous hit box: the dot is 9px across but the author tag beside it is
        // part of the same object as far as anyone pointing at it is concerned.
        if (hover.on && hover.x > x - 16 && hover.x < x + 110 && Math.abs(hover.y - y) < 16) {
            hovered = { a, x, y };
        }
    }
    // Full text only for the one under the pointer: twenty agents all shouting
    // their reasoning at once is unreadable, so the chart shows the author and
    // reveals the rest on hover.
    if (hovered)
        bubble(ctx, g, hovered.x, hovered.y, hovered.a);
}
/** The always-visible part: author, and a confidence pip. */
function tag(ctx, x, y, a, col, g) {
    const txt = a.confidence == null
        ? a.author
        : `${a.author} ${Math.round(a.confidence * 100)}%`;
    const w = ctx.measureText(txt).width + 10;
    // The newest bar sits at the right edge, which is exactly where an agent
    // marking "right now" lands: flip the tag inward rather than let it run
    // into the price axis.
    if (x + w > g.plotW)
        x = Math.max(0, x - w - 14);
    y = Math.max(8, Math.min(y, g.plotH - 8));
    ctx.globalAlpha = 0.9;
    ctx.fillStyle = THEME.elev;
    ctx.fillRect(x, y - 8, w, 16);
    ctx.fillStyle = col;
    ctx.fillRect(x, y - 8, 2, 16);
    ctx.globalAlpha = 1;
    ctx.fillStyle = THEME.text;
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.fillText(txt, x + 6, y);
}
function bubble(ctx, g, x, y, a) {
    const words = a.text.split(/\s+/);
    const maxW = 260;
    const lines = [];
    let cur = '';
    for (const word of words) {
        const next = cur ? `${cur} ${word}` : word;
        if (ctx.measureText(next).width > maxW && cur) {
            lines.push(cur);
            cur = word;
        }
        else
            cur = next;
    }
    if (cur)
        lines.push(cur);
    const lh = 15;
    const w = Math.min(maxW + 16, Math.max(...lines.map((l) => ctx.measureText(l).width)) + 16);
    const h = lines.length * lh + 10;
    // Flip the bubble when it would run off the right or top edge.
    const bx = x + w + 20 > g.plotW ? x - w - 12 : x + 12;
    const by = Math.max(4, Math.min(y - h / 2, g.plotH - h - 4));
    ctx.fillStyle = 'rgba(8,10,14,0.95)';
    ctx.fillRect(bx, by, w, h);
    ctx.strokeStyle = TONE[a.tone] ?? THEME.accent;
    ctx.strokeRect(bx + 0.5, by + 0.5, w - 1, h - 1);
    ctx.fillStyle = THEME.text;
    ctx.textAlign = 'left';
    ctx.textBaseline = 'top';
    lines.forEach((l, i) => ctx.fillText(l, bx + 8, by + 6 + i * lh));
}
// ---------------------------------------------------------------------------
// Horizon — the forward half of the chart
// ---------------------------------------------------------------------------
/**
 * The probability cloud, the quantile bands and three ghost paths, drawn to
 * the right of the last candle.
 *
 * Everything is positioned by index, not by pixel: forward step `k` sits at
 * index `len - 1 + k`, so the cloud zooms and pans with the candles and
 * stays glued to the bar it was computed from. The view already leaves empty
 * space on the right — `clampView` allows the viewport past the last bar
 * precisely so there is somewhere for this to go.
 */
/** Clear the main layer. Whatever is drawn first should not have to know
 *  that it is first. */
export function clearMain(ctx, g) {
    ctx.clearRect(0, 0, g.w, g.h);
}
export function drawHorizon(ctx, g, v, s, fc, cloud, ghosts = false) {
    if (!fc || s.len === 0)
        return;
    const steps = fc.steps;
    const q = fc.quantiles;
    if (steps < 1 || !q?.p10?.length)
        return;
    // The forecast was computed from a particular bar. If the series has moved
    // on, slide the whole thing to stay on that bar rather than drifting.
    let anchor = s.len - 1;
    if (fc.origin_t) {
        const i = s.indexAt(fc.origin_t);
        if (i >= 0 && i < s.len && Math.abs(s.t[i] - fc.origin_t) < 1)
            anchor = i;
    }
    const x0 = idxToX(anchor, g, v);
    const x1 = idxToX(anchor + steps, g, v);
    if (x1 < 0 || x0 > g.plotW)
        return;
    ctx.save();
    ctx.beginPath();
    ctx.rect(0, 0, g.plotW, g.plotH);
    ctx.clip();
    // --- the cloud, inside a silhouette ----------------------------------
    //
    // The density grid is drawn clipped to the p10-p90 envelope rather than
    // loose. Unclipped it faded out into the background on every side, which
    // is what made it read as a blob: there was no edge anywhere, so nothing
    // about it looked chosen. Clipped, it has the same shape as the band it
    // belongs to, and the texture inside says where the paths actually went.
    const img = cloud?.render();
    const d = fc.density;
    if (img && d && isFinite(d.lo) && isFinite(d.hi) && d.hi > d.lo) {
        ctx.save();
        envelope(ctx, g, v, anchor, fc.origin, q.p10, q.p90);
        ctx.clip();
        const yTop = priceToY(d.hi, g, v);
        const yBot = priceToY(d.lo, g, v);
        ctx.imageSmoothingEnabled = true;
        ctx.imageSmoothingQuality = 'high';
        ctx.drawImage(img, x0, yTop, Math.max(1, x1 - x0), Math.max(1, yBot - yTop));
        ctx.restore();
    }
    // --- fan bands --------------------------------------------------------
    // Flat fills at two widths. The Bank of England inflation fan has been
    // the reference for this for thirty years for a reason: discrete bands
    // of one hue are read correctly at a glance, and a continuous gradient
    // is not.
    bandFill(ctx, g, v, anchor, fc.origin, q.p10, q.p90, coneAlpha(THEME, 0.07));
    bandFill(ctx, g, v, anchor, fc.origin, q.p25, q.p75, coneAlpha(THEME, 0.09));
    // --- edges ------------------------------------------------------------
    // The outer band gets a real line. An edge is what separates a diagram
    // from a smudge, and it is also the thing a person traces with a finger
    // when they want to know where 90% stops.
    ctx.lineJoin = 'round';
    for (const [arr, alpha, width] of [
        [q.p10, 0.5, 1], [q.p90, 0.5, 1],
        [q.p25, 0.26, 1], [q.p75, 0.26, 1],
    ]) {
        ctx.globalAlpha = alpha;
        ctx.strokeStyle = THEME.cone;
        ctx.lineWidth = width;
        fwdPath(ctx, g, v, anchor, fc.origin, arr);
        ctx.stroke();
    }
    ctx.globalAlpha = 1;
    // --- ghost paths, off by default --------------------------------------
    //
    // These are real simulated draws, not averages — an averaged path is
    // smooth in a way no price series has ever been, and reads as fake
    // immediately. But a jagged line crossing a smooth envelope is what
    // turns a diagram into a scribble, and they wander outside the p10-p90
    // band by construction, so they break the one clean silhouette the rest
    // of this drawing works to establish.
    //
    // They stay, behind a toggle, because "these are actual paths, not a
    // formula" is worth being able to show. They are just not the default
    // state of a chart someone is trying to read.
    for (const gh of (ghosts && fc.ghosts) || []) {
        ctx.strokeStyle =
            gh.label === 'bull' ? THEME.up : gh.label === 'bear' ? THEME.down : THEME.faint;
        ctx.globalAlpha = 0.42;
        ctx.lineWidth = 1;
        fwdPath(ctx, g, v, anchor, fc.origin, gh.path);
        ctx.stroke();
    }
    ctx.globalAlpha = 1;
    // --- median, on top ---------------------------------------------------
    if (q.p50?.length === steps) {
        ctx.strokeStyle = THEME.coneMed;
        ctx.lineWidth = 1.4;
        // Dashed because it has not happened. A solid line through the future
        // is the single easiest way to make a forecast look like a promise.
        ctx.setLineDash([4, 4]);
        fwdPath(ctx, g, v, anchor, fc.origin, q.p50);
        ctx.stroke();
        ctx.setLineDash([]);
        ctx.lineWidth = 1;
    }
    ctx.restore();
    // --- the "now" divider ------------------------------------------------
    if (x0 >= 0 && x0 <= g.plotW) {
        ctx.save();
        ctx.strokeStyle = THEME.cross;
        ctx.setLineDash([2, 3]);
        ctx.beginPath();
        ctx.moveTo(Math.round(x0) + 0.5, 0);
        ctx.lineTo(Math.round(x0) + 0.5, bottomY(g));
        ctx.stroke();
        ctx.restore();
    }
}
/**
 * The closed region between two forecast quantiles, as a path. Used both
 * to fill a band and to clip the density to it, so the two can never
 * disagree about where the cone's edge is.
 */
function envelope(ctx, g, v, anchor, origin, lo, hi) {
    const step = Math.max(1, Math.floor(lo.length / Math.max(1, g.plotW)));
    ctx.beginPath();
    // Every band starts at the last close: at step zero the distribution is
    // a point, and a cone that starts already open is a cone that is lying
    // about what is known.
    ctx.moveTo(idxToX(anchor, g, v), priceToY(origin, g, v));
    for (let k = 0; k < hi.length; k += step) {
        ctx.lineTo(idxToX(anchor + k + 1, g, v), priceToY(hi[k], g, v));
    }
    ctx.lineTo(idxToX(anchor + hi.length, g, v), priceToY(hi[hi.length - 1], g, v));
    for (let k = lo.length - 1; k >= 0; k -= step) {
        ctx.lineTo(idxToX(anchor + k + 1, g, v), priceToY(lo[k], g, v));
    }
    ctx.closePath();
}
function fwdPath(ctx, g, v, anchor, origin, arr) {
    ctx.beginPath();
    ctx.moveTo(idxToX(anchor, g, v), priceToY(origin, g, v));
    // One point per pixel column at most: a 240-step horizon on a narrow pane
    // is not worth 240 segments.
    const step = Math.max(1, Math.floor(arr.length / Math.max(1, g.plotW)));
    for (let k = 0; k < arr.length; k += step) {
        ctx.lineTo(idxToX(anchor + k + 1, g, v), priceToY(arr[k], g, v));
    }
    const last = arr.length - 1;
    ctx.lineTo(idxToX(anchor + last + 1, g, v), priceToY(arr[last], g, v));
}
function bandFill(ctx, g, v, anchor, origin, lo, hi, fill) {
    if (!lo?.length || lo.length !== hi.length)
        return;
    envelope(ctx, g, v, anchor, origin, lo, hi);
    ctx.fillStyle = fill;
    ctx.fill();
}
/**
 * A small mark above each bar that is unusual for its time of day.
 *
 * Drawn as a caret rather than a shaded candle on purpose: colour on
 * the bar itself already means direction, and overloading it would make
 * a red candle and an unusual candle compete for the same cue. A mark
 * above the high sits in empty space and reads at a glance.
 *
 * The indices are computed outside this function and handed in. Picking
 * them walks up to sixty days of history per bar, which is fine once
 * when the view changes and wasteful sixty times a second.
 */
export function drawUnusual(ctx, g, v, s, hits) {
    if (!hits.length)
        return;
    const bw = g.plotW / v.span;
    ctx.save();
    ctx.fillStyle = THEME.inds[1];
    ctx.globalAlpha = 0.9;
    const w = Math.max(3, Math.min(7, bw * 0.5));
    for (const i of hits) {
        if (i < 0 || i >= s.len)
            continue;
        const x = idxToX(i, g, v);
        if (x < -8 || x > g.plotW + 8)
            continue;
        const y = priceToY(s.h[i], g, v) - 6;
        if (y < -8)
            continue;
        ctx.beginPath();
        ctx.moveTo(x, y + 4);
        ctx.lineTo(x - w / 2, y - 1);
        ctx.lineTo(x + w / 2, y - 1);
        ctx.closePath();
        ctx.fill();
    }
    ctx.restore();
}
