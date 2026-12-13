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
import { ViewCmd } from './viewcmd';
export interface StateSummary {
    symbol: string;
    interval: string;
    price: number;
    as_of: number;
    regime: string;
    narrative: string;
    trend: {
        direction: string;
        strength: number;
        price_vs_slow_pct: number;
    };
    volatility: {
        atr_pct: number;
        percentile: number;
        direction: string;
    };
    momentum_rsi14: number;
    changes: {
        window: string;
        pct: number;
    }[];
    session_range: {
        high: number;
        low: number;
        position: number;
    };
    levels: {
        price: number;
        kind: string;
        touches: number;
        strength: number;
        distance_pct: number;
    }[];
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
export declare class AgentChannel {
    private h;
    private es?;
    private poll;
    private slug;
    private interval;
    private closed;
    constructor(h: AgentHandlers);
    subscribe(slug: string, interval: string): void;
    private open;
    /**
     * State is polled rather than streamed: it is a derived summary, it changes
     * meaningfully on the scale of seconds, and an agent recomputing it per tick
     * would be work nobody asked for.
     */
    private refreshState;
    close(): void;
}
/** Post an annotation as the human, so the write path is demoed from both sides. */
export declare function postAnno(body: Record<string, unknown>): Promise<Anno>;
