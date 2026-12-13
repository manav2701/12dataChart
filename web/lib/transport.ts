import { Series } from './series';
import {
  decode, peek, MSG_BAR_CLOSE, MSG_BAR_UPD, MSG_RESYNC, MSG_SNAPSHOT, MSG_TICK,
  type Decoded,
} from './proto';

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

let override: string | null = null;

/**
 * Point the library at a server other than the one serving the page.
 *
 * Part of the public API: a host embedding this chart will usually be
 * served from somewhere other than the data server, and should not have
 * to set a build-time variable to say so.
 */
export function setApiBase(url: string) {
  override = url.replace(/\/$/, '');
}

export function apiBase() {
  if (override !== null) return override;
  // Next replaces this expression at build time, so it must be written
  // out in full. The typeof guard is what keeps it safe everywhere else:
  // in a plain browser module there is no `process`, and a bare
  // reference threw -- which is precisely the kind of framework leak the
  // no-build page exists to catch.
  if (typeof process !== 'undefined' && process.env && process.env.NEXT_PUBLIC_API_BASE) {
    return process.env.NEXT_PUBLIC_API_BASE.replace(/\/$/, '');
  }
  if (typeof window === 'undefined') return '';
  return window.location.origin;
}

function wsUrl() {
  const base = apiBase();
  return base.replace(/^http/, 'ws') + '/ws';
}

/**
 * One socket, binary frames, reconnect with backoff.
 *
 * The sequence number on each frame is per (symbol, timeframe) and counts
 * from 1, so this client can tell a frame it filtered from a frame it lost.
 * On a gap it does not try to patch the hole: it asks for a new snapshot,
 * because the snapshot is authoritative and a repaired-by-guesswork chart
 * is worse than a redrawn one.
 */
export class Feed {
  private ws?: WebSocket;
  private backoff = 500;
  private closed = false;
  private want: { symbol: string; tf: string; limit: number } | null = null;
  /** Held so close() can cancel it. A pending reconnect is a live timer. */
  private retry?: ReturnType<typeof setTimeout>;

  private health: Health = { gaps: 0, resyncs: 0, reconnects: 0, late: 0, expect: 0 };
  private opened = false;
  /**
   * The symbol id the current snapshot established. Null between asking
   * for a new symbol and the snapshot arriving, during which anything the
   * server is still sending from the previous subscription is dropped
   * rather than written into a series that no longer means the same thing.
   */
  private sym: number | null = null;

  constructor(private series: Series, private h: FeedHandlers) {
    this.open();
  }

  private open() {
    if (this.closed) return;
    this.h.onStatus(this.backoff === 500 ? 'connecting' : 'reconnecting');
    const ws = new WebSocket(wsUrl());
    ws.binaryType = 'arraybuffer';
    this.ws = ws;

    ws.onopen = () => {
      this.backoff = 500;
      if (this.opened) this.bump({ reconnects: this.health.reconnects + 1 });
      this.opened = true;
      this.h.onStatus('live');
      // A reconnect starts a new channel: whatever we were expecting is
      // meaningless until the next snapshot says otherwise.
      this.health.expect = 0;
      this.sym = null;
      if (this.want) this.send(this.want);
    };

    ws.onmessage = (ev) => {
      if (!(ev.data instanceof ArrayBuffer)) return;
      const head = peek(ev.data);
      // A snapshot is the server answering the subscription we last sent,
      // so it defines which symbol this socket is now about. Everything
      // else must agree with it or it is stale traffic from before the
      // switch.
      if (head.kind === MSG_SNAPSHOT) this.sym = head.sym;
      else if (this.sym === null || head.sym !== this.sym) return;

      const d = decode(ev.data, this.series);
      this.track(d);
      this.h.onFrame(d);
    };

    ws.onclose = () => {
      if (this.closed) return;
      this.h.onStatus('reconnecting');
      this.retry = setTimeout(() => this.open(), this.backoff);
      this.backoff = Math.min(this.backoff * 2, 8000);
    };

    ws.onerror = () => ws.close();
  }

  /**
   * Ticks are a channel of their own and carry no timeframe, so they are
   * not sequence-checked here: losing one costs a flicker of the last
   * price, which the next tick corrects. Bars are the thing worth
   * protecting, because a missing bar stays missing.
   */
  private track(d: Decoded) {
    if (d.kind === MSG_TICK) return;

    if (d.kind === MSG_RESYNC) {
      this.bump({ resyncs: this.health.resyncs + 1 });
      return; // the snapshot that follows resets `expect`
    }

    if (d.kind === MSG_SNAPSHOT) {
      this.bump({ expect: d.seq + 1 });
      return;
    }

    if (d.kind === MSG_BAR_UPD || d.kind === MSG_BAR_CLOSE) {
      if (this.health.expect === 0) {
        this.health.expect = d.seq + 1;
        return;
      }
      if (d.seq === this.health.expect) {
        this.health.expect = d.seq + 1;
        return;
      }

      // A number BELOW the one we were expecting is not a loss. It is a
      // frame that overtook another and arrived out of order, and we
      // already hold everything up to `expect`. The decoder has just
      // written it into the bar it belongs to -- an upsert keyed on
      // timestamp, so this is exactly the correction the venue intended
      // and nothing further is needed.
      //
      // This used to resync here, which was wasteful and, worse,
      // misleading: it reported a gap that had not happened and threw
      // away a correct series to re-download it. Only a number ABOVE
      // what we expect means frames went missing.
      if (d.seq < this.health.expect) {
        this.bump({ late: this.health.late + 1 });
        return;
      }

      // Genuinely missing frames. The series can no longer be trusted,
      // so stop reasoning about it and ask for the truth.
      this.bump({ gaps: this.health.gaps + 1, expect: 0 });
      if (this.want) this.send(this.want);
    }
  }

  private bump(patch: Partial<Health>) {
    this.health = { ...this.health, ...patch };
    this.h.onHealth?.(this.health);
  }

  private send(w: { symbol: string; tf: string; limit: number }) {
    this.ws?.send(JSON.stringify({ action: 'subscribe', ...w }));
  }

  subscribe(symbol: string, tf: string, limit = 100000) {
    this.want = { symbol, tf, limit };
    this.health.expect = 0;
    this.sym = null;
    if (this.ws?.readyState === WebSocket.OPEN) this.send(this.want);
  }

  stats(): Health {
    return this.health;
  }

  close() {
    this.closed = true;
    clearTimeout(this.retry);
    this.retry = undefined;
    if (this.ws) {
      // Drop the handlers before closing: onclose would otherwise schedule
      // a reconnect we just cancelled.
      this.ws.onopen = null;
      this.ws.onmessage = null;
      this.ws.onclose = null;
      this.ws.onerror = null;
      this.ws.close();
      this.ws = undefined;
    }
    this.h.onStatus('closed');
  }
}

export { MSG_SNAPSHOT, MSG_TICK };
