/**
 * Applying a view command.
 *
 * The same document arrives three ways — as the reply to a chat message,
 * over the SSE stream when another agent or another tab drives the chart,
 * and from a bare `curl` someone runs on stage — and all three land here.
 * Every field is optional and every operation is idempotent, which is what
 * lets the chat reply and the broadcast of that same reply both be applied
 * without the chart flickering or double-counting an indicator.
 */
export interface HorizonView {
    on?: boolean;
    steps?: number;
    model?: string;
    touches_above?: number;
    touches_below?: number;
    clear_condition?: boolean;
}
export interface ViewCmd {
    symbol?: string;
    interval?: string;
    indicators?: string[];
    add?: string[];
    remove?: string[];
    from?: number;
    to?: number;
    last_ms?: number;
    horizon?: HorizonView;
    reset?: boolean;
    note?: string;
}
/** What the page has to change, resolved from a command. */
export interface Applied {
    symbol?: string;
    interval?: string;
    /** The complete indicator id set after the command, when it changed. */
    indicators?: string[];
    horizonOn?: boolean;
    horizonSteps?: number;
    horizonModel?: string;
    /** A price level to condition on; null clears the condition. */
    condition?: number | null;
    note?: string;
    /** Applied straight to the renderer rather than through React state. */
    view?: {
        kind: 'last';
        ms: number;
    } | {
        kind: 'range';
        from: number;
        to: number;
    } | {
        kind: 'reset';
    };
}
/**
 * Resolve a command against what is currently shown.
 *
 * Pure: it reads the current state and returns the changes, so React owns
 * the state and this file owns the rules. The alternative — letting the
 * command handler call six setters — made the ordering of symbol change
 * versus indicator change matter, which is exactly the kind of thing that
 * breaks once under a projector.
 */
export declare function resolve(cmd: ViewCmd, now: {
    symbol: string;
    interval: string;
    indicators: string[];
}): Applied;
/** Post a view command without a language model anywhere in the path. */
export declare function postView(base: string, symbol: string, cmd: ViewCmd): Promise<boolean>;
