/**
 * Run with: npm test
 *
 * These run against the EMITTED library in public/horizon, not against
 * the TypeScript. That is deliberate: the emitted modules are what the
 * no-framework page loads, so testing them is testing what ships.
 *
 * Node's own test runner. No Jest, no Vitest, no new dependencies --
 * the brief's complaint about bloated build chains applies to our test
 * setup as much as to the chart.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { Series } from '../public/horizon/series.js';
import {
  comparisonSet,
  percentileOf,
  medianOf,
  unusual,
  describe,
  unusualBars,
  MIN_SAMPLES,
} from '../public/horizon/unusual.js';

const MIN = 60_000;
const DAY = 86_400_000;

/** A dense minute grid starting at midnight, `days` long. */
function grid(days, shape = () => [1, 2, 0, 1.5, 0]) {
  const perDay = DAY / MIN;
  const s = new Series(days * perDay + 10);
  for (let d = 0; d < days; d++) {
    for (let k = 0; k < perDay; k++) {
      const t = d * DAY + k * MIN;
      const [o, h, l, c, v] = shape(d, k);
      s.push(t, o, h, l, c, v);
    }
  }
  return s;
}

test('percentile and median are the plain definitions', () => {
  assert.equal(percentileOf([1, 2, 3, 4], 3), 50);
  assert.equal(percentileOf([1, 1, 1], 1), 0, 'strictly below, so ties do not count');
  assert.equal(percentileOf([1, 2, 3], 99), 100);
  assert.equal(medianOf([3, 1, 2]), 2);
  assert.equal(medianOf([4, 1, 2, 3]), 2.5);
  assert.equal(medianOf([]), 0);
});

test('the comparison set is the same minute on previous days', () => {
  const s = grid(30);
  const perDay = DAY / MIN;
  const i = 29 * perDay + 614; // 10:14 on the last day
  const { idx, basis } = comparisonSet(s, i, MIN);

  assert.equal(basis, 'slot');
  assert.equal(idx.length, 29, 'one per earlier day');
  for (const j of idx) {
    assert.equal(s.t[j] % DAY, s.t[i] % DAY, 'every sample is the same clock time');
  }
});

test('too little history falls back to a trailing window, and says so', () => {
  const s = grid(3); // only two earlier days -> under MIN_SAMPLES
  const perDay = DAY / MIN;
  const { idx, basis } = comparisonSet(s, 2 * perDay + 614, MIN);
  assert.equal(basis, 'trailing');
  assert.ok(idx.length > MIN_SAMPLES);
});

test('a daily bar has no time of day, so it never claims one', () => {
  const s = new Series(100);
  for (let d = 0; d < 40; d++) s.push(d * DAY, 1, 2, 0, 1.5, 0);
  const { basis } = comparisonSet(s, 39, DAY);
  assert.equal(basis, 'trailing', 'every daily bar is the same slot; the claim would be empty');
});

test('a quiet hour is not called unusual just for being quiet', () => {
  // The shape of the day this is built to defeat: 03:00 is always calm,
  // 14:00 is always busy. A trailing window would flag both.
  const perDay = DAY / MIN;
  const s = new Series(31 * perDay + 10);
  for (let d = 0; d < 31; d++) {
    for (let k = 0; k < perDay; k++) {
      const hour = Math.floor(k / 60);
      const wide = hour >= 13 && hour < 15;
      const range = wide ? 10 : 1;
      s.push(d * DAY + k * MIN, 100, 100 + range, 100, 100 + range / 2, 0);
    }
  }
  const quiet = unusual(s, 30 * perDay + 3 * 60, MIN)[0];   // 03:00, range 1
  const busy = unusual(s, 30 * perDay + 14 * 60, MIN)[0];   // 14:00, range 10

  assert.equal(quiet.basis, 'slot');
  assert.equal(busy.basis, 'slot');
  assert.equal(quiet.pct, 0, 'a typical 03:00 is typical FOR 03:00');
  assert.equal(busy.pct, 0, 'a typical 14:00 is typical FOR 14:00, not an event');
  assert.equal(describe(quiet), 'unusually quiet');
});

test('a genuine spike is caught at the hour it happens in', () => {
  const perDay = DAY / MIN;
  const s = new Series(31 * perDay + 10);
  for (let d = 0; d < 31; d++) {
    for (let k = 0; k < perDay; k++) {
      const last = d === 30 && k === 3 * 60;
      const range = last ? 50 : 1;
      s.push(d * DAY + k * MIN, 100, 100 + range, 100, 100 + range / 2, 0);
    }
  }
  const r = unusual(s, 30 * perDay + 3 * 60, MIN)[0];
  assert.equal(r.pct, 100);
  assert.equal(r.ratio, 50, 'fifty times the typical 03:00');
  assert.equal(describe(r), 'highest in memory');
});

test('volume absent from the feed is reported as absent, not as zero', () => {
  const s = grid(30); // every bar has v = 0, as crypto does here
  const vol = unusual(s, 29 * (DAY / MIN) + 100, MIN).find((r) => r.key === 'volume');
  assert.equal(vol.absent, true);
  assert.equal(vol.pct, null, 'a percentile over a column of zeros would be a lie');
  assert.equal(describe(vol), 'not in this feed');
});

test('volume is read normally when the feed carries it', () => {
  const perDay = DAY / MIN;
  const s = new Series(31 * perDay + 10);
  for (let d = 0; d < 31; d++) {
    for (let k = 0; k < perDay; k++) {
      s.push(d * DAY + k * MIN, 100, 101, 99, 100, d === 30 && k === 600 ? 900 : 100);
    }
  }
  const vol = unusual(s, 30 * perDay + 600, MIN).find((r) => r.key === 'volume');
  assert.equal(vol.absent, undefined);
  assert.equal(vol.pct, 100);
  assert.equal(vol.ratio, 9);
});

test('range and move are different questions', () => {
  const perDay = DAY / MIN;
  const s = new Series(31 * perDay + 10);
  for (let d = 0; d < 31; d++) {
    for (let k = 0; k < perDay; k++) {
      // Last bar: covers a lot of ground, ends where it started.
      const last = d === 30 && k === 600;
      if (last) s.push(d * DAY + k * MIN, 100, 150, 50, 100, 0);
      else s.push(d * DAY + k * MIN, 100, 101, 99, 100.5, 0);
    }
  }
  const [range, move] = unusual(s, 30 * perDay + 600, MIN);
  assert.equal(range.pct, 100, 'a huge range');
  assert.equal(move.pct, 0, 'and nothing to show for it');
});

test('marking unusual bars only looks at the window asked for', () => {
  const perDay = DAY / MIN;
  const s = new Series(31 * perDay + 10);
  for (let d = 0; d < 31; d++) {
    for (let k = 0; k < perDay; k++) {
      const spike = d === 30 && (k === 600 || k === 601);
      const range = spike ? 40 : 1;
      s.push(d * DAY + k * MIN, 100, 100 + range, 100, 100, 0);
    }
  }
  const base = 30 * perDay;
  const hits = unusualBars(s, base + 590, base + 610, MIN, 95);
  assert.deepEqual(hits, [base + 600, base + 601]);
  assert.deepEqual(unusualBars(s, base + 300, base + 400, MIN, 95), [], 'nothing outside it');
});

test('an index off the end returns nothing rather than throwing', () => {
  const s = grid(2);
  assert.deepEqual(unusual(s, 999_999, MIN), []);
  assert.deepEqual(unusual(s, -1, MIN), []);
  assert.deepEqual(comparisonSet(s, 0, MIN).idx, []);
});
