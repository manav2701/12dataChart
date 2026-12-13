/**
 * The bar store, under conditions a real feed produces and a hand-written
 * test does not: duplicates, late corrections, bars from before anything we
 * hold, and the same frame delivered twice because a socket resynced.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { Series } from '../public/horizon/series.js';

const MIN = 60_000;
const T0 = 1_797_120_000_000;

/** xorshift64: a seed is a complete repro, which Math.random is not. */
function rng(seed = 0x9e3779b97f4a7c15n) {
  let x = seed;
  return () => {
    x ^= x << 13n; x &= 0xffffffffffffffffn;
    x ^= x >> 7n;
    x ^= x << 17n; x &= 0xffffffffffffffffn;
    return Number(x % 1_000_000n) / 1_000_000;
  };
}

function dense(n) {
  const s = new Series(n + 16);
  for (let i = 0; i < n; i++) s.push(T0 + i * MIN, 10, 12, 8, 11, 1);
  return s;
}

test('a bar with the newest timestamp replaces rather than appends', () => {
  const s = dense(5);
  assert.equal(s.upsert(T0 + 4 * MIN, 1, 2, 0, 1.5, 9), false);
  assert.equal(s.len, 5);
  assert.equal(s.c[4], 1.5);
  assert.equal(s.corrections, 0, 'the live bar being revised is not a correction');
});

test('a late bar is written into its own slot and counted', () => {
  const s = dense(5);
  assert.equal(s.upsert(T0 + 1 * MIN, 10, 99, 8, 11, 1), false);
  assert.equal(s.len, 5, 'a correction never grows the series');
  assert.equal(s.h[1], 99);
  assert.equal(s.corrections, 1);
});

test('a bar older than anything held is counted, not hidden', () => {
  const s = dense(5);
  assert.equal(s.upsert(T0 - 10 * MIN, 1, 1, 1, 1, 1), false);
  assert.equal(s.rejected, 1);
  assert.equal(s.len, 5);
});

test('a timestamp off this timeframe grid is refused', () => {
  const s = dense(5);
  s.upsert(T0 + MIN + 17_000, 1, 1, 1, 1, 1);
  assert.equal(s.rejected, 1);
  assert.equal(s.len, 5);
});

test('applying the same frame twice leaves the series identical', () => {
  const a = dense(40);
  const b = dense(40);
  const frame = [T0 + 7 * MIN, 1, 2, 0, 1.25, 3];
  a.upsert(...frame);
  b.upsert(...frame);
  b.upsert(...frame);
  for (const k of ['t', 'o', 'h', 'l', 'c', 'v']) {
    assert.deepEqual([...a[k].slice(0, a.len)], [...b[k].slice(0, b.len)], k);
  }
  assert.equal(a.len, b.len);
});

test('FUZZ: no delivery order can leave the series out of order', () => {
  const r = rng();
  for (let trial = 0; trial < 300; trial++) {
    const s = new Series(600);
    const n = 1 + Math.floor(r() * 120);
    for (let i = 0; i < n; i++) s.push(T0 + i * MIN, 10, 12, 8, 11, 1);

    // Then a storm: duplicates, late corrections, far-past bars, bars off
    // the grid, all interleaved the way a damaged socket delivers them.
    for (let k = 0; k < 400; k++) {
      const pick = r();
      const slot = Math.floor(r() * (n + 4)) - 2;
      let t = T0 + slot * MIN;
      if (pick > 0.85) t += Math.floor(r() * 59_000);
      if (pick > 0.95) t = T0 - Math.floor(r() * 1e6);
      s.upsert(t, 10, 10 + r() * 5, 8 - r() * 5, 10 + r(), r());
    }

    assert.ok(s.len <= s.cap);
    for (let i = 1; i < s.len; i++) {
      assert.ok(s.t[i] > s.t[i - 1], `t[${i}] <= t[${i - 1}] after trial ${trial}`);
    }
    for (let i = 0; i < s.len; i++) {
      assert.ok(Number.isFinite(s.c[i]) && Number.isFinite(s.h[i]), `bar ${i} is not a number`);
    }
    assert.equal(s.len, Math.max(n, s.len), 'a correction must never shrink the series');
  }
});

test('FUZZ: indexAt never points outside the series', () => {
  const r = rng(0x1234_5678_9abc_def0n);
  const s = dense(500);
  for (let k = 0; k < 20_000; k++) {
    const t = T0 + (r() * 600 - 50) * MIN;
    const i = s.indexAt(t);
    assert.ok(i >= -1 && i < s.len, `indexAt(${t}) = ${i}`);
    if (i >= 0) assert.ok(s.t[i] <= t);
    if (i + 1 < s.len) assert.ok(s.t[i + 1] > t);
  }
});

test('the ring drops the oldest half rather than growing without bound', () => {
  const s = new Series(64);
  for (let i = 0; i < 400; i++) s.push(T0 + i * MIN, 1, 1, 1, 1, 1);
  assert.ok(s.len <= 64);
  for (let i = 1; i < s.len; i++) assert.ok(s.t[i] > s.t[i - 1]);
  assert.equal(s.c[s.len - 1], 1);
});
