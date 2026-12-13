/**
 * How unusual is this bar?
 *
 * The second most-requested thing we found in the research (169 points)
 * was relative volume: not "volume was 4.2 million", which means nothing
 * on its own, but "volume is four times what this hour normally sees".
 * Every desk tool has some version of it and most charting products make
 * you write a script.
 *
 * Two departures from the usual RVOL, both deliberate.
 *
 * FIRST: it is not about volume. Twelve Data returns no volume for
 * crypto on any plan, and every symbol here is crypto -- our bars carry
 * v: 0.0 and always will. Building the headline feature on a field that
 * is structurally empty would have been a demo that works on a slide and
 * not on the data. So the same question is asked of the fields we
 * actually have: how big is this bar's range, and how big is its move,
 * measured against what is normal. Volume is still reported when a feed
 * provides it, and says so plainly when it does not.
 *
 * SECOND, and this is the part that matters: the comparison is against
 * THE SAME TIME OF DAY, not against a trailing average.
 *
 * A trailing window is the easy implementation and it is wrong in a way
 * that is hard to see. Markets have a shape to the day -- the open is
 * violent, the middle is quiet, the close is busy again. Crypto has no
 * bell, but it has the same effect from Asia, Europe and US desks waking
 * up in turn. Compare 03:00 against a trailing twelve hours and every
 * quiet overnight bar looks suspiciously calm while every ordinary
 * morning bar looks like an event. The reading is then loudest exactly
 * when it is least informative.
 *
 * So the comparison set for 10:14 is every other 10:14 we hold. That is
 * what makes "unusual" mean unusual, rather than "later in the day".
 *
 * When there is not enough history for that -- a fresh symbol, or a
 * daily chart where every bar is the same slot -- it falls back to a
 * trailing window and SAYS SO. A statistic that silently changes what it
 * measures is worse than one that admits it is guessing.
 *
 * No DOM here, no canvas, no framework. Core layer.
 */

import type { Series } from './series';

const DAY_MS = 86_400_000;

/** Below this many comparable bars, same-slot is not worth trusting. */
export const MIN_SAMPLES = 8;
/** How far back to gather same-slot history. */
export const LOOKBACK_DAYS = 60;
/** Trailing window when same-slot cannot be used. */
export const TRAILING_BARS = 120;

export type Basis = 'slot' | 'trailing' | 'none';

export interface Reading {
  key: 'range' | 'move' | 'volume';
  label: string;
  /** The bar's own value, in price units (or shares, for volume). */
  value: number;
  /** 0-100: the share of comparable bars this one exceeds. */
  pct: number | null;
  /** How many times the typical value this is. Null when typical is 0. */
  ratio: number | null;
  /** The middle of the comparison set, for context. */
  typical: number;
  /** How many bars it was compared against. */
  n: number;
  basis: Basis;
  /** Set when the field is structurally absent, e.g. crypto volume. */
  absent?: boolean;
}

/**
 * Indices to compare bar `i` against.
 *
 * Same slot of day first; a trailing window if that is too thin.
 * Returned rather than the values themselves so the caller can measure
 * whichever field it likes over one selection.
 */
export function comparisonSet(
  s: Series,
  i: number,
  tfMs: number,
): { idx: number[]; basis: Basis } {
  if (i <= 0) return { idx: [], basis: 'none' };

  // A timeframe that does not divide the day has no stable slot: the
  // same clock time falls on a different offset each day, so there is
  // nothing to line up. A daily bar is one slot by definition.
  const slotted = tfMs > 0 && tfMs < DAY_MS && DAY_MS % tfMs === 0;

  if (slotted) {
    const want = ((s.t[i] % DAY_MS) + DAY_MS) % DAY_MS;
    const perDay = DAY_MS / tfMs;
    const idx: number[] = [];
    // Step back a whole day at a time. Bars are a dense grid, so the
    // same slot is exactly `perDay` indices back -- no search needed,
    // and no risk of drifting onto a neighbouring slot.
    for (let d = 1; d <= LOOKBACK_DAYS; d++) {
      const j = i - d * perDay;
      if (j < 0) break;
      // Trust but verify: a reload or a venue halt can leave the grid
      // imperfect, and a wrong slot is worse than a smaller sample.
      if ((((s.t[j] % DAY_MS) + DAY_MS) % DAY_MS) === want) idx.push(j);
    }
    if (idx.length >= MIN_SAMPLES) return { idx, basis: 'slot' };
  }

  const from = Math.max(0, i - TRAILING_BARS);
  const idx: number[] = [];
  for (let j = from; j < i; j++) idx.push(j);
  return { idx, basis: idx.length ? 'trailing' : 'none' };
}

/** Share of `vals` strictly below `v`, as 0-100. */
export function percentileOf(vals: number[], v: number): number {
  let below = 0;
  for (const x of vals) if (x < v) below++;
  return (below / vals.length) * 100;
}

export function medianOf(vals: number[]): number {
  if (!vals.length) return 0;
  const a = vals.slice().sort((p, q) => p - q);
  const m = a.length >> 1;
  return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2;
}

function reading(
  key: Reading['key'],
  label: string,
  value: number,
  vals: number[],
  basis: Basis,
): Reading {
  if (!vals.length) {
    return { key, label, value, pct: null, ratio: null, typical: 0, n: 0, basis: 'none' };
  }
  const typical = medianOf(vals);
  return {
    key,
    label,
    value,
    pct: percentileOf(vals, value),
    ratio: typical > 0 ? value / typical : null,
    typical,
    n: vals.length,
    basis,
  };
}

/**
 * Read bar `i` against its comparable history.
 *
 * `range` is high minus low: how much ground the bar covered, which is
 * the honest measure of activity when there is no volume to read.
 * `move` is close minus open in absolute terms: how much of that ground
 * it kept. A bar can have a huge range and a tiny move, and the pair
 * says something the single number does not.
 */
export function unusual(s: Series, i: number, tfMs: number): Reading[] {
  if (i < 0 || i >= s.len) return [];
  const { idx, basis } = comparisonSet(s, i, tfMs);

  const ranges = idx.map((j) => s.h[j] - s.l[j]);
  const moves = idx.map((j) => Math.abs(s.c[j] - s.o[j]));

  const out: Reading[] = [
    reading('range', 'Range', s.h[i] - s.l[i], ranges, basis),
    reading('move', 'Move', Math.abs(s.c[i] - s.o[i]), moves, basis),
  ];

  // Volume is reported only when the feed actually carries it. Every
  // crypto pair on Twelve Data returns zero, and a percentile over a
  // column of zeros would be a confident-looking lie.
  const anyVolume = s.v[i] > 0 || idx.some((j) => s.v[j] > 0);
  if (anyVolume) {
    out.push(reading('volume', 'Volume', s.v[i], idx.map((j) => s.v[j]), basis));
  } else {
    out.push({
      key: 'volume',
      label: 'Volume',
      value: 0,
      pct: null,
      ratio: null,
      typical: 0,
      n: 0,
      basis: 'none',
      absent: true,
    });
  }
  return out;
}

/** Plain words for a percentile, so the number is not the only cue. */
export function describe(r: Reading): string {
  if (r.absent) return 'not in this feed';
  if (r.pct === null) return 'no history to compare';
  if (r.pct >= 99) return 'highest in memory';
  if (r.pct >= 95) return 'very unusual';
  if (r.pct >= 80) return 'busier than usual';
  if (r.pct >= 20) return 'ordinary';
  if (r.pct >= 5) return 'quieter than usual';
  return 'unusually quiet';
}

/** How the comparison was made, said plainly. */
export function basisLabel(b: Basis, n: number): string {
  if (b === 'slot') return `vs the same time of day, ${n} days`;
  if (b === 'trailing') return `vs the previous ${n} bars`;
  return 'not enough history';
}

/**
 * Indices in [from, to) whose range sits at or above `pct`.
 *
 * Used to mark the unusual bars on the chart itself. Computed over the
 * visible window only -- the whole point of the readout is the bars you
 * are looking at, and scanning 40,000 to shade 240 would be work done
 * to be thrown away.
 */
export function unusualBars(
  s: Series,
  from: number,
  to: number,
  tfMs: number,
  pct = 95,
): number[] {
  const hits: number[] = [];
  for (let i = Math.max(1, from); i < Math.min(to, s.len); i++) {
    const { idx } = comparisonSet(s, i, tfMs);
    if (idx.length < MIN_SAMPLES) continue;
    const v = s.h[i] - s.l[i];
    let below = 0;
    for (const j of idx) if (s.h[j] - s.l[j] < v) below++;
    if ((below / idx.length) * 100 >= pct) hits.push(i);
  }
  return hits;
}
