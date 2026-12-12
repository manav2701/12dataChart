import { Series } from './series';
import { decode, MSG_SNAPSHOT, MSG_TICK, type Decoded } from './proto';

export type Status = 'connecting' | 'live' | 'reconnecting' | 'closed';

export interface FeedHandlers {
  onFrame: (d: Decoded) => void;
  onStatus: (s: Status) => void;
}

export function apiBase() {
  const env = process.env.NEXT_PUBLIC_API_BASE;
  if (env) return env.replace(/\/$/, '');
  if (typeof window === 'undefined') return '';
  return window.location.origin;
}

function wsUrl() {
  const base = apiBase();
  return base.replace(/^http/, 'ws') + '/ws';
}

/** One socket, binary frames, reconnect with backoff. */
export class Feed {
  private ws?: WebSocket;
  private backoff = 500;
  private closed = false;
  private want: { symbol: string; tf: string; limit: number } | null = null;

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
      this.h.onStatus('live');
      if (this.want) this.send(this.want);
    };

    ws.onmessage = (ev) => {
      if (!(ev.data instanceof ArrayBuffer)) return;
      const d = decode(ev.data, this.series);
      this.h.onFrame(d);
    };

    ws.onclose = () => {
      if (this.closed) return;
      this.h.onStatus('reconnecting');
      setTimeout(() => this.open(), this.backoff);
      this.backoff = Math.min(this.backoff * 2, 8000);
    };

    ws.onerror = () => ws.close();
  }

  private send(w: { symbol: string; tf: string; limit: number }) {
    this.ws?.send(JSON.stringify({ action: 'subscribe', ...w }));
  }

  subscribe(symbol: string, tf: string, limit = 100000) {
    this.want = { symbol, tf, limit };
    if (this.ws?.readyState === WebSocket.OPEN) this.send(this.want);
  }

  close() {
    this.closed = true;
    this.ws?.close();
  }
}

export { MSG_SNAPSHOT, MSG_TICK };
