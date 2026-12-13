/**
 * The Gambit palette, read off the terminal itself rather than invented.
 *
 * The finding that matters: Gambit's whole interface is ONE hue. Every
 * accent sampled landed between 320 and 331 degrees -- price, change,
 * watchlist, sparkline, the donut, even the candle wicks. There is no green
 * anywhere in it. A single teal note at 190 appears once, and reads as an
 * accident of the screenshot rather than a second colour.
 *
 * That is why this file has a rose ramp and no second hue. Every surface,
 * border and accent in the platform is a stop on it, so nothing has to be
 * chosen twice.
 *
 * Candle colours are deliberately NOT part of the ramp. A trading desk
 * expects green and red, and taking that away to be stylish costs more than
 * it earns -- so green/red is the default and the Gambit-faithful scheme
 * (white up, rose down) is one switch away.
 */
/** The ramp. Dark to light, the way it is used. */
export declare const ROSE: {
    readonly 950: "#05050A";
    readonly 900: "#08090D";
    readonly 850: "#0C0D13";
    readonly 800: "#12131A";
    readonly 750: "#191A23";
    readonly 700: "#23242F";
    readonly 600: "#3A2C36";
    readonly 500: "#7A5269";
    readonly 400: "#9F6883";
    readonly 300: "#A56A88";
    readonly 200: "#B45A8F";
    readonly 100: "#C087AA";
    readonly 50: "#EDCFE2";
};
export declare const INK: {
    readonly bright: "#FCFDFF";
    readonly text: "#E8E6EC";
    readonly dim: "#A9A3B2";
    readonly faint: "#6E6878";
};
/** The one cool note in Gambit, kept for things that are neither good nor bad. */
export declare const TEAL = "#5A94A0";
export type CandleScheme = 'classic' | 'gambit' | 'colorblind';
export declare const CANDLE_SCHEMES: Record<CandleScheme, {
    label: string;
    note: string;
    up: string;
    down: string;
    upWick: string;
    downWick: string;
}>;
