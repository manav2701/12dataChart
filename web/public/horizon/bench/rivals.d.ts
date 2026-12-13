/**
 * The other charting libraries, measured on our data, in your browser.
 *
 * Every one of these is a library the brief forbids us from shipping,
 * and none of them is shipped. They are fetched from a CDN at the
 * moment you press Run and dropped when the page closes:
 * `web/package.json` still lists exactly `next`, `react` and
 * `react-dom`, and nothing here is imported anywhere the application
 * can reach. The import below goes through `new Function` for that
 * reason -- a bare `import()` of a literal URL is something a bundler
 * will happily try to resolve and inline at build time, and then the
 * claim on the front page would quietly stop being true.
 *
 * On fairness, because a benchmark that flatters its author is worth
 * nothing:
 *
 *  - Every engine gets the same bars, the same container size and the
 *    same viewport, and they run one at a time so they are not fighting
 *    for the processor.
 *  - Libraries that have no candlestick primitive (uPlot, Chart.js,
 *    dygraphs) are run as line charts and labelled as line charts, and
 *    OUR engine is run as a line chart too in that group. Comparing our
 *    candles against their lines would be measuring the shape, not the
 *    library.
 *  - "Library ms" is download and parse. It is the one number a CDN
 *    makes unfair in our favour, since our renderer is already on the
 *    page -- so it is reported separately and never folded into the
 *    total.
 *  - Where a library simply cannot take the input -- a hundred thousand
 *    candles is past what some of them will attempt in a reasonable
 *    time -- the run is abandoned on a timer and the row says so
 *    instead of being dropped.
 */
export type Kind = 'candles' | 'line';
export interface Bars {
    t: Float64Array;
    o: Float64Array;
    h: Float64Array;
    l: Float64Array;
    c: Float64Array;
    len: number;
}
export interface Rival {
    id: string;
    label: string;
    version: string;
    kind: Kind;
    /** What the thing actually is, in one line, for the table. */
    note: string;
    /** Bundle cost as the CDN serves it, for context. */
    url: string;
    load(): Promise<unknown>;
    build(host: HTMLElement, bars: Bars, mod: unknown): Promise<Handle>;
}
export interface Handle {
    /** Move the viewport to [from, to) in bar indices. */
    pan(from: number, to: number): void;
    destroy(): void;
}
export declare const RIVALS: Rival[];
