import test from 'node:test';
import assert from 'node:assert/strict';

import { Series } from '../public/horizon/series.js';
import { Roller, partialBar } from '../public/horizon/replay.js';

const MIN = 60_000;
const Q = 15 * MIN;

/**
 * Minute bars whose price is the minute index, so any lookahead shows
 * up as a number that has not happened yet.
 */
function minutes(n, start = 0) {
  const s = new Series(n + 10);
  for (let k = 0; k < n; k++) {
    const p = k;
    s.push(start + k * MIN, p, p + 0.5, p - 0.5, p, 1);
  }
  return s;
}

test('a closed period aggregates to the same bar you would expect', () => {
  const src = minutes(30);
  const r = new Roller(src, Q);
  r.advanceTo(29 * MIN);

  assert.equal(r.out.len, 2);
  assert.equal(r.out.t[0], 0);
  assert.equal(r.out.o[0], 0, 'open is the first minute');
  assert.equal(r.out.c[0], 14, 'close is the last minute of the period');
  assert.equal(r.out.h[0], 14.5);
  assert.equal(r.out.l[0], -0.5);
  assert.equal(r.out.v[0], 15, 'volume sums');
});

test('THE ONE THAT MATTERS: a period in progress shows no future', () => {
  const src = minutes(30);
  const r = new Roller(src, Q);
  // Four minutes into the second quarter-hour.
  r.advanceTo(18 * MIN);

  const i = r.out.len - 1;
  assert.equal(r.out.t[i], Q, 'we are in the second period');
  assert.equal(r.out.o[i], 15, 'opened at minute 15');
  assert.equal(r.out.c[i], 18, 'close is where price is NOW');
  assert.equal(r.out.h[i], 18.5, 'the high is only as far as it has got');
  assert.ok(r.out.h[i] < 29, 'and emphatically not the finished high');
});

test('advancing one minute at a time matches jumping straight there', () => {
  const a = new Roller(minutes(60), Q);
  const b = new Roller(minutes(60), Q);
  for (let k = 0; k <= 47; k++) a.advanceTo(k * MIN);
  b.advanceTo(47 * MIN);

  assert.equal(a.out.len, b.out.len);
  for (let i = 0; i < a.out.len; i++) {
    assert.equal(a.out.t[i], b.out.t[i]);
    assert.equal(a.out.o[i], b.out.o[i]);
    assert.equal(a.out.h[i], b.out.h[i]);
    assert.equal(a.out.l[i], b.out.l[i]);
    assert.equal(a.out.c[i], b.out.c[i]);
  }
});

test('scrubbing backwards rebuilds rather than leaving a bar half-undone', () => {
  const r = new Roller(minutes(60), Q);
  r.advanceTo(50 * MIN);
  const far = r.out.len;
  r.advanceTo(18 * MIN);

  assert.ok(r.out.len < far, 'the later bars are gone');
  const i = r.out.len - 1;
  assert.equal(r.out.c[i], 18);
  assert.equal(r.out.h[i], 18.5, 'the high from the future did not survive');
});

test('two timeframes on one clock agree about the close', () => {
  const src = minutes(60);
  const fast = new Roller(src, 5 * MIN);
  const slow = new Roller(src, Q);
  const T = 37 * MIN;
  fast.advanceTo(T);
  slow.advanceTo(T);

  // Whatever the period, the last price is the last price.
  assert.equal(fast.out.c[fast.out.len - 1], 37);
  assert.equal(slow.out.c[slow.out.len - 1], 37);
  // And the slow high is at least the fast high: it contains it.
  assert.ok(slow.out.h[slow.out.len - 1] >= fast.out.h[fast.out.len - 1]);
});

test('the partial bar reports how far through it is', () => {
  const r = new Roller(minutes(30), Q);
  const T = 20 * MIN;          // five minutes into the second period
  r.advanceTo(T);
  const p = partialBar(r, T);

  assert.equal(p.openedAt, Q);
  assert.equal(p.elapsedMs, 5 * MIN);
  assert.equal(p.remainingMs, 10 * MIN);
  assert.ok(Math.abs(p.pctComplete - 33.33) < 0.1);
});

test('replaying to the end matches a plain rollup of everything', () => {
  const src = minutes(45);
  const r = new Roller(src, Q);
  r.advanceTo(Infinity);
  assert.equal(r.out.len, 3);
  assert.equal(r.out.c[2], 44);
  assert.equal(r.out.v[2], 15);
});

test('an empty source produces an empty output, not a crash', () => {
  const r = new Roller(new Series(10), Q);
  r.advanceTo(99 * MIN);
  assert.equal(r.out.len, 0);
  assert.equal(partialBar(r, 0), null);
});
