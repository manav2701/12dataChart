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

const FONT = {
  family:
    "ui-sans-serif, -apple-system, 'Segoe UI', Inter, system-ui, sans-serif",
  sizeSmall: 10,
  sizeMedium: 11,
  sizeLarge: 13,
};
