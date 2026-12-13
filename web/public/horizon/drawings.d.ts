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
export declare const DRAW_KINDS: readonly ["trend", "ray", "extended", "arrow", "hline", "hray", "vline", "cross", "rect", "ellipse", "fib", "measure", "marker", "note"];
export type DrawKind = (typeof DRAW_KINDS)[number];
export type Tool = DrawKind | 'cursor' | 'eraser';
export declare const DRAW_LABEL: Record<DrawKind, string>;
export declare function pointsNeeded(k: DrawKind): 1 | 2;
/** A point in the market's own units. */
export interface Pt {
    t: number;
    p: number;
}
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
export declare function tToIdx(t: number, s: Series, tfMs: number): number;
/** The inverse of tToIdx. */
export declare function idxToT(i: number, s: Series, tfMs: number): number;
export declare const FIB_RATIOS: number[];
export interface XY {
    x: number;
    y: number;
}
export type Seg = [number, number, number, number];
/**
 * The line work of a drawing, in pixels. `w` and `h` are the price pane.
 */
export declare function segments(kind: DrawKind, a: XY, b: XY, w: number, h: number): Seg[];
export declare function distToSeg(px: number, py: number, [x1, y1, x2, y2]: Seg): number;
/** How far a pixel is from a drawing's ink. */
export declare function distTo(kind: DrawKind, a: XY, b: XY, w: number, h: number, px: number, py: number): number;
