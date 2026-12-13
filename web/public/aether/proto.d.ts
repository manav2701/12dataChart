import { Series } from './series';
export declare const MSG_TICK = 1;
export declare const MSG_BAR_UPD = 2;
export declare const MSG_BAR_CLOSE = 3;
export declare const MSG_SNAPSHOT = 4;
export declare const MSG_RESYNC = 5;
export interface Decoded {
    kind: number;
    tf: number;
    sym: number;
    /** Per-channel, where a channel is one (symbol, timeframe). Consecutive. */
    seq: number;
    /** frames the server had to drop for us, on a resync notice */
    skipped?: number;
    /** present for ticks */
    price?: number;
    ts?: number;
    /** number of bars written, for snapshots */
    count?: number;
    /** true when a new bar was appended rather than the last one updated */
    appended?: boolean;
}
/**
 * Read the header without touching the series.
 *
 * Needed because decoding writes as it parses, and a frame for a symbol
 * we have just stopped watching must never reach the series: in-flight
 * BTC bars landing in a freshly-cleared ETH series put a 48,000 print in
 * a 1,480 chart, and the price scale then covers both.
 */
export declare function peek(buf: ArrayBuffer): {
    kind: number;
    tf: number;
    sym: number;
    seq: number;
};
/**
 * Decode one binary frame straight into the series. No intermediate objects,
 * no JSON.parse: a 5000-bar snapshot is 240KB here against ~1.4MB of JSON.
 */
export declare function decode(buf: ArrayBuffer, s: Series): Decoded;
export declare const TF_MS: Record<string, number>;
