import { Series } from './series';
import { MSG_SNAPSHOT, MSG_TICK, type Decoded } from './proto';
export type Status = 'connecting' | 'live' | 'reconnecting' | 'closed';
/** What the socket has had to recover from, for anyone who wants to show it. */
export interface Health {
    /** Gaps this client detected in the sequence and repaired. */
    gaps: number;
    /** Times the server told us it had dropped frames for us. */
    resyncs: number;
    /** Times the socket dropped and came back. */
    reconnects: number;
    /** Frames that arrived after a later one. Applied, not repaired. */
    late: number;
    /** Sequence number we expect on the next bar frame. 0 before the snapshot. */
    expect: number;
}
export interface FeedHandlers {
    onFrame: (d: Decoded) => void;
    onStatus: (s: Status) => void;
    onHealth?: (h: Health) => void;
}
/**
 * Point the library at a server other than the one serving the page.
 *
 * Part of the public API: a host embedding this chart will usually be
 * served from somewhere other than the data server, and should not have
 * to set a build-time variable to say so.
 */
export declare function setApiBase(url: string): void;
export declare function apiBase(): string;
/**
 * One socket, binary frames, reconnect with backoff.
 *
 * The sequence number on each frame is per (symbol, timeframe) and counts
 * from 1, so this client can tell a frame it filtered from a frame it lost.
 * On a gap it does not try to patch the hole: it asks for a new snapshot,
 * because the snapshot is authoritative and a repaired-by-guesswork chart
 * is worse than a redrawn one.
 */
export declare class Feed {
    private series;
    private h;
    private ws?;
    private backoff;
    private closed;
    private want;
    /** Held so close() can cancel it. A pending reconnect is a live timer. */
    private retry?;
    private health;
    private opened;
    /**
     * The symbol id the current snapshot established. Null between asking
     * for a new symbol and the snapshot arriving, during which anything the
     * server is still sending from the previous subscription is dropped
     * rather than written into a series that no longer means the same thing.
     */
    private sym;
    constructor(series: Series, h: FeedHandlers);
    private open;
    /**
     * Ticks are a channel of their own and carry no timeframe, so they are
     * not sequence-checked here: losing one costs a flicker of the last
     * price, which the next tick corrects. Bars are the thing worth
     * protecting, because a missing bar stays missing.
     */
    private track;
    private bump;
    private send;
    subscribe(symbol: string, tf: string, limit?: number): void;
    stats(): Health;
    close(): void;
}
export { MSG_SNAPSHOT, MSG_TICK };
