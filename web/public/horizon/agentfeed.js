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
import { apiBase } from './transport.js';
export class AgentChannel {
    h;
    es;
    poll = 0;
    slug = '';
    interval = '1min';
    closed = false;
    constructor(h) {
        this.h = h;
    }
    subscribe(slug, interval) {
        this.slug = slug;
        this.interval = interval;
        this.open();
        this.refreshState();
    }
    open() {
        this.es?.close();
        if (this.closed)
            return;
        const url = `${apiBase()}/v1/stream/${this.slug}?interval=${encodeURIComponent(this.interval)}&closes_only=true`;
        const es = new EventSource(url);
        this.es = es;
        es.addEventListener('hello', (e) => {
            try {
                const d = JSON.parse(e.data);
                this.h.onAnnos(d.annotations ?? []);
                if (d.state)
                    this.h.onState(d.state);
            }
            catch {
                // A malformed hello is not worth tearing the chart down for.
            }
        });
        es.addEventListener('annotation', (e) => {
            try {
                this.h.onAnno(JSON.parse(e.data));
            }
            catch { }
        });
        es.addEventListener('view', (e) => {
            try {
                this.h.onView(JSON.parse(e.data));
            }
            catch { }
        });
        // EventSource reconnects on its own; the server replays `hello` on the
        // new connection, so the annotation list re-syncs without extra work.
    }
    /**
     * State is polled rather than streamed: it is a derived summary, it changes
     * meaningfully on the scale of seconds, and an agent recomputing it per tick
     * would be work nobody asked for.
     */
    refreshState() {
        clearInterval(this.poll);
        const tick = () => {
            fetch(`${apiBase()}/v1/chart/${this.slug}/state?interval=${encodeURIComponent(this.interval)}&lookback=1000`)
                .then((r) => (r.ok ? r.json() : null))
                .then((j) => !this.closed && this.h.onState(j))
                .catch(() => { });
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
export async function postAnno(body) {
    const r = await fetch(`${apiBase()}/v1/annotations`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
    });
    if (!r.ok)
        throw new Error((await r.json().catch(() => ({}))).error ?? `HTTP ${r.status}`);
    return (await r.json()).annotation;
}
