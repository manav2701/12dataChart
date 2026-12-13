/** Painting and hit-testing for the person's own drawings. */
import type { Series } from '../series';
import { Drawing } from '../drawings';
import { Geom, View } from './layers';
/** The topmost drawing under the pointer, or null. */
export declare function hitDrawing(list: Drawing[], x: number, y: number, g: Geom, v: View, s: Series, tfMs: number): Drawing | null;
export declare function drawDrawings(ctx: CanvasRenderingContext2D, g: Geom, v: View, s: Series, tfMs: number, list: Drawing[], draft: Drawing | null): void;
