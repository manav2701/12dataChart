/**
 * One palette, read from CSS.
 *
 * The renderer used to carry its own hex literals. That is fine until there
 * are two themes, at which point the panels and the canvas each hold half a
 * palette and drift apart silently — a chart that stays dark inside a light
 * page looks like a bug, and no test would ever catch it.
 *
 * So the stylesheet owns every colour and this reads it back. The cost is
 * one `getComputedStyle` per theme change, which happens when a person
 * clicks a button; the gain is that the two halves cannot disagree.
 */
export type Palette = {
    bg: string;
    panel: string;
    elev: string;
    line: string;
    grid: string;
    text: string;
    dim: string;
    faint: string;
    up: string;
    down: string;
    accent: string;
    accentDim: string;
    accentSoft: string;
    cone: string;
    coneMed: string;
    coneFill: string;
    tagInk: string;
    cross: string;
    future: string;
    inds: string[];
};
export type ThemeName = 'dark' | 'light';
/** Read the live palette off the document. */
export declare function readPalette(): Palette;
/** `rgba()` from the theme's cone fill triple, so band alphas stay in CSS. */
export declare function coneAlpha(p: Palette, a: number): string;
export declare function currentTheme(): ThemeName;
/**
 * Apply a theme and tell everyone. Returns the new palette.
 *
 * The event, rather than a React context, because the canvas renderer is not
 * a React tree and should not have to become one to learn about a colour.
 */
export declare function setTheme(name: ThemeName): Palette;
/** Restore the stored choice before first paint. Defaults to dark. */
export declare function initTheme(): ThemeName;
/**
 * Swap the up/down pair without changing the theme.
 *
 * The candle scheme is two CSS variables, so the renderer learns about it
 * the same way it learns about everything else: it re-reads the palette
 * off the document. One mechanism, not two.
 */
export declare function applyScheme(up: string, down: string): Palette;
export declare function onTheme(cb: (p: Palette) => void): () => void;
