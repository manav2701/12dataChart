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
  bg: string; panel: string; elev: string; line: string; grid: string;
  text: string; dim: string; faint: string;
  up: string; down: string;
  accent: string; accentDim: string; accentSoft: string;
  cone: string; coneMed: string; coneFill: string;
  tagInk: string; cross: string; future: string;
  inds: string[];
};

export type ThemeName = 'dark' | 'light';

const KEY = 'horizon.theme';

function v(cs: CSSStyleDeclaration, name: string): string {
  return cs.getPropertyValue(name).trim();
}

/** Read the live palette off the document. */
export function readPalette(): Palette {
  const cs = getComputedStyle(document.documentElement);
  return {
    bg: v(cs, '--bg'), panel: v(cs, '--panel'), elev: v(cs, '--elev'),
    line: v(cs, '--line'), grid: v(cs, '--grid'),
    text: v(cs, '--text'), dim: v(cs, '--dim'), faint: v(cs, '--faint'),
    up: v(cs, '--up'), down: v(cs, '--down'),
    accent: v(cs, '--accent'), accentDim: v(cs, '--accent-dim'),
    accentSoft: v(cs, '--accent-soft'),
    cone: v(cs, '--cone'), coneMed: v(cs, '--cone-med'),
    coneFill: v(cs, '--cone-fill'),
    tagInk: v(cs, '--tag-ink'), cross: v(cs, '--cross'), future: v(cs, '--future'),
    inds: [1, 2, 3, 4, 5, 6].map((i) => v(cs, `--ind-${i}`)),
  };
}

/** `rgba()` from the theme's cone fill triple, so band alphas stay in CSS. */
export function coneAlpha(p: Palette, a: number): string {
  return `rgba(${p.coneFill}, ${a})`;
}

export function currentTheme(): ThemeName {
  if (typeof document === 'undefined') return 'dark';
  return document.documentElement.dataset.theme === 'light' ? 'light' : 'dark';
}

/**
 * Apply a theme and tell everyone. Returns the new palette.
 *
 * The event, rather than a React context, because the canvas renderer is not
 * a React tree and should not have to become one to learn about a colour.
 */
export function setTheme(name: ThemeName): Palette {
  document.documentElement.dataset.theme = name;
  try { localStorage.setItem(KEY, name); } catch { /* private mode */ }
  const p = readPalette();
  window.dispatchEvent(new CustomEvent<Palette>('horizon:theme', { detail: p }));
  return p;
}

/** Restore the stored choice before first paint. Defaults to dark. */
export function initTheme(): ThemeName {
  let stored: string | null = null;
  try { stored = localStorage.getItem(KEY); } catch { /* ignore */ }
  const name: ThemeName = stored === 'light' ? 'light' : 'dark';
  document.documentElement.dataset.theme = name;
  return name;
}

/**
 * Swap the up/down pair without changing the theme.
 *
 * The candle scheme is two CSS variables, so the renderer learns about it
 * the same way it learns about everything else: it re-reads the palette
 * off the document. One mechanism, not two.
 */
export function applyScheme(up: string, down: string) {
  const el = document.documentElement;
  el.style.setProperty('--up', up);
  el.style.setProperty('--down', down);
  const pal = readPalette();
  window.dispatchEvent(new CustomEvent<Palette>('horizon:theme', { detail: pal }));
  return pal;
}

export function onTheme(cb: (p: Palette) => void): () => void {
  const h = (e: Event) => cb((e as CustomEvent<Palette>).detail);
  window.addEventListener('horizon:theme', h);
  return () => window.removeEventListener('horizon:theme', h);
}
