/**
 * The agent-side channel, consumed by the browser.
 *
 * The chart already has a WebSocket carrying binary frames at tick rate; this
 * is the same server's SSE endpoint, and the browser subscribes to it for one
 * reason: to see what agents are doing. `closes_only` keeps it to one event a
 * bar, and annotations arrive whatever interval the human is looking at.
 *
 * Using the agent endpoint for this is deliberate. If it breaks, the demo
 * breaks in front of us rather than in front of a judge's agent.
 */

import { Anno } from './render/layers';
import { apiBase } from './transport';
import { ViewCmd } from './viewcmd';

export interface StateSummary {
  symbol: string;
  interval: string;
  price: number;
  as_of: number;
  regime: string;
  narrative: string;
  trend: { direction: string; strength: number; price_vs_slow_pct: number };
  volatility: { atr_pct: number; percentile: number; direction: string };
  momentum_rsi14: number;
  changes: { window: string; pct: number }[];
  session_range: { high: number; low: number; position: number };
  levels: { price: number; kind: string; touches: number; strength: number; distance_pct: number }[];
}

export interface AgentHandlers {
  onAnnos: (list: Anno[]) => void;
  onAnno: (a: Anno) => void;
  onState: (s: StateSummary | null) => void;
  /**
   * Someone drove the chart. Could be this tab's own chat message coming
   * back around, another tab, Claude Desktop over MCP, or a curl on the
   * podium — the browser cannot tell and does not need to.
   */
  onView: (cmd: ViewCmd) => void;
}

export class AgentChannel {
  private es?: EventSource;
  private poll = 0;
  private slug = '';
  private interval = '1min';
  private closed = false;

  constructor(private h: AgentHandlers) {}

  subscribe(slug: string, interval: string) {
    this.slug = slug;
    this.interval = interval;
    this.open();
    this.refreshState();
  }

  private open() {
    this.es?.close();
    if (this.closed) return;
    const url = `${apiBase()}/v1/stream/${this.slug}?interval=${encodeURIComponent(this.interval)}&closes_only=true`;
    const es = new EventSource(url);
    this.es = es;

    es.addEventListener('hello', (e) => {
      try {
        const d = JSON.parse((e as MessageEvent).data);
        this.h.onAnnos(d.annotations ?? []);
        if (d.state) this.h.onState(d.state);
      } catch {
        // A malformed hello is not worth tearing the chart down for.
      }
    });

    es.addEventListener('annotation', (e) => {
      try {
        this.h.onAnno(JSON.parse((e as MessageEvent).data));
      } catch {}
    });

    es.addEventListener('view', (e) => {
      try {
        this.h.onView(JSON.parse((e as MessageEvent).data));
      } catch {}
    });

    // EventSource reconnects on its own; the server replays `hello` on the
    // new connection, so the annotation list re-syncs without extra work.
  }

  /**
   * State is polled rather than streamed: it is a derived summary, it changes
   * meaningfully on the scale of seconds, and an agent recomputing it per tick
   * would be work nobody asked for.
   */
  private refreshState() {
    clearInterval(this.poll);
    const tick = () => {
      fetch(`${apiBase()}/v1/chart/${this.slug}/state?interval=${encodeURIComponent(this.interval)}&lookback=1000`)
        .then((r) => (r.ok ? r.json() : null))
        .then((j) => !this.closed && this.h.onState(j))
        .catch(() => {});
    };
    tick();
    this.poll = window.setInterval(tick, 4000);
  }

  close() {
    this.closed = true;
    clearInterval(this.poll);
    this.es?.close();
  }
}

/** Post an annotation as the human, so the write path is demoed from both sides. */
export async function postAnno(body: Record<string, unknown>) {
  const r = await fetch(`${apiBase()}/v1/annotations`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error ?? `HTTP ${r.status}`);
  return (await r.json()).annotation as Anno;
}
