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
import { type Geom, type View } from './layers';
export type ChartType = 'candlestick' | 'hollowCandle' | 'heikinAshi' | 'bar' | 'line' | 'stepLine' | 'area' | 'baseline';
export declare const CHART_TYPES: ChartType[];
export declare const CHART_TYPE_LABEL: Record<ChartType, string>;
/**
 * Open-high-low-close bars: a vertical range with an open tick to the left
 * and a close tick to the right. The oldest chart type there is, and still
 * the most legible one when bars are narrow.
 */
export declare function drawOHLC(ctx: CanvasRenderingContext2D, g: Geom, v: View, s: Series, first: number, last: number, bw: number): void;
/**
 * Line, step, area and baseline all walk the same closes; they differ only
 * in how the path is closed and filled, so they share one pass.
 */
export declare function drawLineish(ctx: CanvasRenderingContext2D, g: Geom, v: View, s: Series, first: number, last: number, kind: 'line' | 'stepLine' | 'area' | 'baseline'): void;
/**
 * Candle bodies and wicks, hollow or filled.
 *
 * Hollow candles carry one more bit than ordinary ones: the outline says
 * whether the bar closed above its open, the fill says whether it closed
 * above the PREVIOUS close. A green hollow candle that is drifting down
 * against yesterday reads differently from a green filled one, and on an
 * ordinary chart those are the same picture.
 */
export declare function drawCandleBodies(ctx: CanvasRenderingContext2D, g: Geom, v: View, s: Series, first: number, last: number, bw: number, hollow: boolean, ha: boolean): void;
