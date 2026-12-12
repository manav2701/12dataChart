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
export const ROSE = {
  950: '#05050A',
  900: '#08090D',
  850: '#0C0D13',
  800: '#12131A',
  750: '#191A23',
  700: '#23242F',
  600: '#3A2C36',
  500: '#7A5269',
  400: '#9F6883',
  300: '#A56A88',
  200: '#B45A8F',
  100: '#C087AA',
  50: '#EDCFE2',
} as const;

export const INK = {
  bright: '#FCFDFF',
  text: '#E8E6EC',
  dim: '#A9A3B2',
  faint: '#6E6878',
} as const;

/** The one cool note in Gambit, kept for things that are neither good nor bad. */
export const TEAL = '#5A94A0';

export type CandleScheme = 'classic' | 'gambit' | 'colorblind';

export const CANDLE_SCHEMES: Record<
  CandleScheme,
  { label: string; note: string; up: string; down: string; upWick: string; downWick: string }
> = {
  classic: {
    label: 'Green / red',
    note: 'What every desk expects. The default for a reason.',
    up: '#26A96C',
    down: '#E5484D',
    upWick: '#3DBE82',
    downWick: '#F06A6E',
  },
  gambit: {
    label: 'Rose / white',
    note: 'Gambit\u2019s own scheme: one hue, no green. The forecast cone is then the only other colour on screen.',
    up: '#FCFDFF',
    down: '#AE5D8E',
    upWick: '#D8D5DE',
    downWick: '#C087AA',
  },
  colorblind: {
    label: 'Blue / amber',
    note: 'Safe for deuteranopia and protanopia, which green/red is not.',
    up: '#4C8DFF',
    down: '#F2A93B',
    upWick: '#7BABFF',
    downWick: '#F7C476',
  },
};

/** A hex colour at an alpha, for the volume bars under the candles. */
function fade(hex: string, a: number): string {
  const h = hex.replace('#', '');
  const n = parseInt(h.length === 3 ? h.split('').map((d) => d + d).join('') : h, 16);
  return `rgba(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}, ${a})`;
}

const FONT = {
  family:
    "ui-sans-serif, -apple-system, 'Segoe UI', Inter, system-ui, sans-serif",
  sizeSmall: 10,
  sizeMedium: 11,
  sizeLarge: 13,
};

/** A TradeCanvas theme in the Gambit palette, for a given candle scheme. */
export function gambitTheme(scheme: CandleScheme = 'classic') {
  const c = CANDLE_SCHEMES[scheme];
  return {
    name: `aether-${scheme}`,
    background: ROSE[950],
    text: INK.text,
    textSecondary: INK.dim,
    // Grid lines sit barely above the background. On a dark chart a visible
    // grid competes with the data for attention and always loses.
    grid: 'rgba(122,82,105,0.14)',
    crosshair: ROSE[100],
    candleUp: c.up,
    candleDown: c.down,
    candleUpWick: c.upWick,
    candleDownWick: c.downWick,
    lineColor: ROSE[100],
    areaTopColor: 'rgba(192,135,170,0.26)',
    areaBottomColor: 'rgba(192,135,170,0.01)',
    // Volume follows the candles. Leaving it green and red while the
    // candles went rose was the one place the single-hue idea visibly
    // broke, and it looked like a bug rather than a choice.
    volumeUp: fade(c.up, 0.32),
    volumeDown: fade(c.down, 0.32),
    axisLine: 'rgba(122,82,105,0.22)',
    axisLabel: INK.dim,
    axisLabelBackground: ROSE[850],
    font: FONT,
  };
}

/** The same ramp as CSS custom properties, so the chrome and the chart agree. */
export const CSS_VARS: Record<string, string> = {
  '--g-950': ROSE[950],
  '--g-900': ROSE[900],
  '--g-850': ROSE[850],
  '--g-800': ROSE[800],
  '--g-750': ROSE[750],
  '--g-700': ROSE[700],
  '--g-600': ROSE[600],
  '--g-500': ROSE[500],
  '--g-400': ROSE[400],
  '--g-300': ROSE[300],
  '--g-200': ROSE[200],
  '--g-100': ROSE[100],
  '--g-50': ROSE[50],
  '--ink': INK.bright,
  '--ink-text': INK.text,
  '--ink-dim': INK.dim,
  '--ink-faint': INK.faint,
  '--teal': TEAL,
};
