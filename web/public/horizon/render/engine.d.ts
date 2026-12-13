import type { ChartType } from './styles';
import { Series } from '../series';
import { IndicatorSet, Spec } from '../indicators';
import { Forecast } from '../horizon';
import { Anno } from './layers';
import { Drawing, Tool } from '../drawings';
export interface Stats {
    fps: number;
    bars: number;
    visible: number;
    drawMs: number;
}
/**
 * One rAF loop, dirty flags, three canvases. React never touches this: the
 * data path is WebSocket -> typed array -> rAF -> canvas, and nothing else.
 */
export declare class ChartEngine {
    private host;
    private series;
    private tfMs;
    private bg;
    private main;
    private fx;
    private bgc;
    private mainc;
    private fxc;
    private g;
    /** Indicators, computed here and nowhere else. */
    readonly inds: IndicatorSet;
    /** What agents have drawn. Small; redrawn with the crosshair. */
    private annos;
    /** The forward forecast, and the crossfading density grid behind it. */
    private fc;
    private cloud;
    /** Bars of empty space to hold open to the right, for the forecast. */
    private forward;
    private ghosts;
    private v;
    /**
     * Take the next price range outright instead of easing into it.
     *
     * Easing is right for a live tick, where a jumping axis is a distraction.
     * It is wrong for the first paint and for a jump to a new symbol or
     * timeframe, where there is no previous range to ease FROM: the scale
     * then crawls up from zero over a dozen frames and the candles sit off
     * the top of the canvas until it arrives. On a throttled tab -- a
     * background window, a slow phone -- that is seconds of blank chart.
     * The brief calls this a layout jump, and it is.
     */
    private snapPrice;
    private type;
    private cross;
    private dirtyBg;
    private dirtyMain;
    private dirtyFx;
    private raf;
    private dpr;
    private ro?;
    private offTheme?;
    private frames;
    private fpsAt;
    private lastDraw;
    stats: Stats;
    onStats?: (s: Stats) => void;
    /**
     * The bar under the cursor, or null when the cursor has left the
     * plot. Fired only when it changes, so a host can hang an expensive
     * readout off it without throttling.
     */
    onHover?: (idx: number | null) => void;
    private lastHover;
    /** Mark bars that are unusual for their time of day. Off by default. */
    private markUnusual;
    private unusualHits;
    /** The window the marks were computed for, so they are not recomputed
     *  on every frame of a pan that has not moved a whole bar. */
    private unusualFor;
    /** The person's own drawings, kept apart from what agents draw. */
    private drawings;
    private undoStack;
    private tool;
    /** A two-point drawing waiting for its second point. */
    private draft;
    private draftFrom;
    private drewAt;
    /** The list changed, so the host can store it. */
    onDrawings?: (list: Drawing[]) => void;
    /** One drawing was just completed. */
    onDrawn?: (d: Drawing) => void;
    private dragging;
    private dragX;
    private dragI0;
    private follow;
    constructor(host: HTMLElement, series: Series, tfMs: number);
    private mk;
    setChartType(t: ChartType): void;
    /** Bar indices currently on screen, clamped to what the series holds. */
    visibleRange(): {
        first: number;
        last: number;
    };
    get chartType(): ChartType;
    setTimeframe(ms: number): void;
    /** Changing the indicator set can change the layout, so re-measure. */
    setIndicators(specs: Spec[]): void;
    /**
     * A new forecast. The cloud crossfades from the previous grid over 300ms,
     * which is what makes it breathe rather than snap.
     */
    setForecast(f: Forecast | null): void;
    get forecast(): Forecast | null;
    /** Show individual simulated paths through the cloud. */
    setGhosts(on: boolean): void;
    setAnnos(list: Anno[]): void;
    addAnno(a: Anno): void;
    get annoCount(): number;
    setTool(t: Tool): void;
    /** Swap in another list, e.g. on a symbol change. Not undoable. */
    setDrawings(list: Drawing[]): void;
    private commitDrawings;
    undoDrawing(): void;
    clearDrawings(): void;
    setDrawingText(id: number, text: string): void;
    /** The bar and price under a pixel, snapped to the bar. */
    private pointAt;
    private finish;
    /** A press with a drawing tool in hand. */
    private toolDown;
    /** Snap back to the right edge showing the most recent `span` bars. */
    resetView(): void;
    /**
     * Show the most recent `ms` of history.
     *
     * The caller asks in time because that is how people think — "the last
     * two hours" — while the view is indexed in bars, because that is how
     * the renderer thinks. Converting here keeps both honest: a gap in the
     * data means two hours is fewer than 120 one-minute bars, and a binary
     * search over the timestamps gets that right where arithmetic would not.
     */
    showLast(ms: number): void;
    /** An absolute window, both ends in epoch milliseconds. */
    showRange(from: number, to: number): void;
    /**
     * How much empty space to keep to the right of the last candle.
     *
     * A forecast drawn past the right edge is a forecast nobody sees, so the
     * viewport has to make room for it. Capped at a third of the span: the
     * past is still the subject of the chart.
     */
    private room;
    invalidate(full?: boolean): void;
    /** Called when new data arrives. */
    onData(appended: boolean): void;
    private resize;
    /** Split the height between price, volume and the oscillator pane. */
    private layout;
    private bindInput;
    private clampView;
    /** Price range from the visible slice only. */
    private autoPrice;
    private loop;
    setMarkUnusual(on: boolean): void;
    get marksUnusual(): boolean;
    /**
     * Pick the unusual bars, but only when the window has actually moved.
     *
     * The selection walks up to sixty days back per visible bar. That is
     * a few thousand reads -- nothing once, and far too much sixty times
     * a second, so it is keyed on the window and the series length.
     */
    private refreshUnusual;
    /**
     * Tell the host which bar the cursor is over, when it changes.
     *
     * Rounded to a bar index rather than passed as a pixel, because the
     * host is asking a question about a bar and should not have to know
     * how the view maps to the screen -- that knowledge belongs here.
     */
    private reportHover;
    /** Benchmark hook: pan across the whole history and report worst frame. */
    destroy(): void;
}
