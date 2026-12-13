/**
 * Applying an agent's view command to Horizon's own engine.
 *
 * This replaces the adapter that used to translate the same commands for a
 * third-party widget. It is shorter for one reason: there is no longer a
 * second chart to keep in step, so nothing here has to poll for the other
 * side to settle, re-apply a setting a reload silently reverted, or guess
 * which of two objects owns a method. The engine either did it or threw.
 */
import type { ChartEngine } from './render/engine';
import type { Series } from './series';
import { type ChartType } from './render/styles';
export interface DrawLike {
    tool: string;
    from_t?: number | null;
    to_t?: number | null;
    from_price?: number | null;
    to_price?: number | null;
    text?: string | null;
}
export interface HorizonLike {
    on?: boolean | null;
    steps?: number | null;
    model?: string | null;
}
/** Which overlay the terminal should have open. */
export type Panel = 'none' | 'horizon' | 'replay';
export declare function panelOf(name: string): Panel | null;
export interface ViewCmdLike {
    symbol?: string | null;
    interval?: string | null;
    indicators?: string[] | null;
    add?: string[] | null;
    remove?: string[] | null;
    last_ms?: number | null;
    reset?: boolean | null;
    draw?: DrawLike[] | null;
    chart_type?: string | null;
    horizon?: HorizonLike | null;
    panel?: string | null;
}
export declare function knownTool(tool: string): boolean;
export declare function chartTypeOf(name: string): ChartType | null;
export interface DriveResult {
    /** Human-readable summary of what changed, or null if nothing did. */
    note: string | null;
    /** Tools the agent asked for that this renderer does not have. */
    refused: string[];
}
export declare function applyToChart(e: ChartEngine, s: Series, cmd: ViewCmdLike, opts: {
    symbol: string;
    interval: string;
    indicators: string[];
    setSymbol: (v: string) => void;
    setInterval: (v: string) => void;
    setIndicators: (v: string[]) => void;
    setChartType: (v: ChartType) => void;
    /** Open or put away one of the terminal's overlays. */
    setPanel?: (p: Panel) => void;
    setHorizonSteps?: (n: number) => void;
    setHorizonModel?: (m: string) => void;
}): DriveResult;
