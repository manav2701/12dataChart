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
import { type Palette } from './theme';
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
    model: {
        kind: string;
        paths: number;
        block: number;
        lookback_used: number;
        description: string;
    };
    n_paths: number;
    quantiles: Quantiles;
    terminal: {
        mean: number;
        sd: number;
        p05: number;
        p95: number;
        prob_above_origin: number;
    };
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
export declare const DENSITY_ROWS = 160;
/**
 * Holds the current and previous density grid and paints them into a small
 * offscreen canvas, crossfading between the two.
 */
export declare class Cloud {
    private cv;
    private ctx;
    private img?;
    private prev?;
    private cur?;
    private cols;
    private rows;
    private at;
    /** Accept a new grid; the crossfade starts now. */
    push(g: Grid): void;
    get ready(): boolean;
    /**
     * Force the next `render` to rebuild the bitmap.
     *
     * `render` rebuilds the bitmap from the lookup table on every call, so the
     * new colours arrive as soon as the engine redraws. What this clears is
     * the crossfade: mid-blend, `prev` holds a grid that would be re-coloured
     * with the new table and fade *into* the same grid, a 300ms dissolve
     * between two identical images.
     */
    repaint(): void;
    /** True while the crossfade is still running, so the engine keeps repainting. */
    get animating(): boolean;
    /**
     * Rasterise into the offscreen canvas and return it. Row 0 of the grid is
     * the lowest price, and canvas y grows downward, so rows are written
     * bottom-up here rather than flipped by the caller.
     */
    render(): HTMLCanvasElement | null;
}
/**
 * Density → colour, derived from the palette rather than written down.
 *
 * The ramp runs background → cone → cone-highlight. That one formula gives
 * the right answer in both themes without a second hardcoded list: on dark
 * it climbs out of near-black into blue and brightens, and on paper it sinks
 * from white into blue and deepens. Density always means *more ink*, which
 * is the only reading that survives changing the background.
 *
 * It was previously four fixed stops tuned for a black page. On the light
 * theme that ramp started at navy — the sparse tails of the cone, which
 * should be the faintest part of it, came out as the darkest.
 */
export declare function rebuildCloudLUT(p: Palette): void;
export interface HorizonOpts {
    symbol: string;
    interval: string;
    steps: number;
    model?: string;
    density?: number;
}
export declare function fetchForecast(o: HorizonOpts, signal?: AbortSignal): Promise<Forecast | null>;
/**
 * The same forecast, made `back` bars ago, over bars that have since
 * happened. The server builds it from a fresh ensemble and records nothing,
 * so asking for one never disturbs the live cone or its calibration.
 */
export declare function fetchHindcast(o: HorizonOpts & {
    back: number;
}, signal?: AbortSignal): Promise<Forecast | null>;
export declare function fetchConditional(o: HorizonOpts, condition: Record<string, number | undefined>, signal?: AbortSignal): Promise<Forecast | null>;
