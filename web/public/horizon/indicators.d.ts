/**
 * The browser-side mirror of `server/src/engine/indicators.rs`.
 *
 * Two implementations of the same maths is a cost worth paying exactly once:
 * it means changing an EMA period is instant — no round trip, no flicker —
 * while an agent reading the API gets the identical numbers. The tests in the
 * Rust module and the asserts here are checking the same definitions, so if
 * they ever drift, one of them is wrong rather than both being "a variant".
 *
 * Everything writes into reused Float64Arrays. A recompute on a 120,000-bar
 * series is about a millisecond and happens on bar close, not per frame, so
 * the cost never lands inside the render loop.
 */
import { Series } from './series';
export type Pane = 'price' | 'osc';
export interface Spec {
    /** Stable key: also the legend label. */
    id: string;
    kind: 'ema' | 'sma' | 'rsi' | 'atr' | 'bb' | 'vwap' | 'macd';
    params: number[];
}
export interface Line {
    id: string;
    label: string;
    pane: Pane;
    /** Which sub-pane this line shares. All price lines share 'price'; each
     *  oscillator gets its own, because an RSI in 0-100 and a MACD in dollars
     *  have no common scale and stacking them makes both unreadable. */
    paneKey: string;
    color: string;
    /** Length is `len`; entries before warmup are NaN. */
    buf: Float64Array;
    len: number;
    /** Draw as a filled histogram instead of a polyline (MACD). */
    hist?: boolean;
    /** Fill between this line and the named one (Bollinger band). */
    fillTo?: string;
}
/** `ema20`, `rsi14`, `bb20_2`, `macd12_26_9`, `vwap` — same grammar as the API. */
export declare function parseSpec(s: string): Spec | null;
export declare function parseSpecs(s: string): Spec[];
/** Grow-only scratch buffer pool, keyed by line id. */
declare class Pool {
    private bufs;
    get(key: string, len: number): Float64Array;
    drop(prefix: string): void;
}
export declare class IndicatorSet {
    specs: Spec[];
    lines: Line[];
    private pool;
    private stamp;
    set(specs: Spec[]): void;
    has(id: string): boolean;
    toggle(spec: Spec): void;
    /** Cheap no-op when nothing has changed since the last call. */
    recompute(s: Series, force?: boolean): void;
    private line;
    private paneKey;
    private build;
    /** How many oscillator sub-panes the layout must make room for. */
    oscPanes(): string[];
    needsOsc(): boolean;
}
export declare function sma(v: Float64Array, n: number, p: number, out: Float64Array): Float64Array<ArrayBufferLike>;
export declare function ema(v: Float64Array, n: number, p: number, out: Float64Array): Float64Array<ArrayBufferLike>;
export declare function rsi(v: Float64Array, n: number, p: number, out: Float64Array): Float64Array<ArrayBufferLike>;
export declare function atr(s: Series, n: number, p: number, out: Float64Array): Float64Array<ArrayBufferLike>;
export declare function bbands(v: Float64Array, n: number, p: number, k: number, mid: Float64Array, up: Float64Array, lo: Float64Array): void;
/** Anchored on the UTC day, matching the server. */
export declare function vwap(s: Series, n: number, out: Float64Array): Float64Array<ArrayBufferLike>;
export declare function macd(v: Float64Array, n: number, fast: number, slow: number, sig: number, m: Float64Array, signal: Float64Array, hist: Float64Array, pool: Pool): void;
/** The presets the toolbar offers. */
export declare const PRESETS: {
    id: string;
    label: string;
}[];
export {};
