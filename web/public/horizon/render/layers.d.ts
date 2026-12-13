import { Series } from '../series';
import { type ChartType } from './styles';
import { Line } from '../indicators';
import type { Cloud, Forecast } from '../horizon';
import { type Palette } from '../theme';
/**
 * The live palette, filled from CSS by `applyPalette`.
 *
 * Mutated in place rather than reassigned so that every module which
 * imported it keeps pointing at the same object. The starting values are
 * the dark theme's, and exist only so the first frame has something to draw
 * with if it beats `applyPalette` to the canvas.
 */
export declare const THEME: Palette;
/** Copy a palette into THEME, keeping the identity every module holds. */
export declare function applyPalette(p: Palette): void;
export interface Geom {
    w: number;
    h: number;
    padR: number;
    padB: number;
    plotW: number;
    plotH: number;
    volH: number;
    /** Oscillator pane height; 0 when no oscillator is on. */
    oscH: number;
}
/** Y of the bottom of the last pane: everything above the time axis. */
export declare function bottomY(g: Geom): number;
/** Top of the oscillator pane. */
export declare function oscTop(g: Geom): number;
export interface View {
    i0: number;
    span: number;
    pMin: number;
    pMax: number;
}
export declare function niceStep(raw: number): number;
export declare function fmtPrice(p: number, step?: number): string;
/**
 * Axis labels on the viewer's own clock, not UTC.
 *
 * A chart that says 09:37 while the person reading it has 13:37 on their
 * wrist cannot be talked to: they ask for a line "from 9:37", the server
 * resolves it somewhere else, and the drawing lands hours away with
 * nothing on screen to explain it. The axis, the replay clock and the
 * words people say are now one clock, and it is the local one.
 */
export declare function fmtTime(ms: number, spanMs: number): string;
/** Grid, price axis, time axis. Repainted only when the viewport changes. */
export declare function drawGrid(ctx: CanvasRenderingContext2D, g: Geom, v: View, s: Series, tfMs: number): void;
export declare function idxToX(i: number, g: Geom, v: View): number;
export declare function xToIdx(x: number, g: Geom, v: View): number;
export declare function priceToY(p: number, g: Geom, v: View): number;
export declare function yToPrice(y: number, g: Geom, v: View): number;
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
export declare function drawCandles(ctx: CanvasRenderingContext2D, g: Geom, v: View, s: Series, type?: ChartType): void;
export interface Cross {
    x: number;
    y: number;
    on: boolean;
}
/** Last-price line, crosshair, axis labels. Cheap; repainted every frame. */
export declare function drawFx(ctx: CanvasRenderingContext2D, g: Geom, v: View, s: Series, cross: Cross, tfMs: number): void;
/**
 * Indicator lines, drawn with the same pixel-column discipline as the
 * candles: at 100,000 visible bars a naive polyline is 100,000 `lineTo`
 * calls per repaint, which is the same stall the candles hit. Past one bar
 * per pixel we keep one point per column, which is all the screen can show.
 *
 * NaN is "no value here" — the pen lifts rather than drawing a line to zero.
 */
export declare function drawOverlays(ctx: CanvasRenderingContext2D, g: Geom, v: View, s: Series, lines: Line[]): void;
export interface Anno {
    id: number;
    symbol: string;
    interval: string;
    shape: 'marker' | 'level' | 'zone' | 'trend' | 'note' | 'fib' | 'ray';
    t: number;
    price: number;
    t2: number | null;
    price2: number | null;
    text: string;
    author: string;
    tone: 'bull' | 'bear' | 'info';
    confidence: number | null;
}
/**
 * What an agent drew, on the chart the human is watching.
 *
 * On the fx canvas with the crosshair, because there are tens of these rather
 * than tens of thousands and they should move with the pointer, not wait for
 * a data repaint. Positioned by timestamp, so a mark stays on its bar through
 * every zoom and pan.
 */
export declare function drawAnnos(ctx: CanvasRenderingContext2D, g: Geom, v: View, s: Series, annos: Anno[], hover: Cross): void;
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
export declare function clearMain(ctx: CanvasRenderingContext2D, g: Geom): void;
export declare function drawHorizon(ctx: CanvasRenderingContext2D, g: Geom, v: View, s: Series, fc: Forecast | null, cloud: Cloud | null, ghosts?: boolean): void;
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
export declare function drawUnusual(ctx: CanvasRenderingContext2D, g: Geom, v: View, s: Series, hits: number[]): void;
