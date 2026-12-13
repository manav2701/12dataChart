import test from 'node:test';
import assert from 'node:assert/strict';

import { Series } from '../public/horizon/series.js';
import {
  DRAW_KINDS, DRAW_LABEL, pointsNeeded, tToIdx, idxToT, segments, distTo,
} from '../public/horizon/drawings.js';

const MIN = 60_000;

function bars(n) {
  const s = new Series(n + 1);
  for (let i = 0; i < n; i++) s.push(1_000_000 + i * MIN, 1, 2, 0, 1, 0);
  return s;
}

test('there are at least ten tools and each has a name and geometry', () => {
  assert.ok(DRAW_KINDS.length >= 10);
  for (const k of DRAW_KINDS) {
    assert.ok(DRAW_LABEL[k], k);
    assert.ok([1, 2].includes(pointsNeeded(k)), k);
    const segs = segments(k, { x: 10, y: 10 }, { x: 50, y: 40 }, 800, 400);
    assert.ok(segs.length > 0, k);
    assert.ok(segs.flat().every(Number.isFinite), k);
  }
});

test('time and index round-trip inside the data and beyond both ends', () => {
  const s = bars(10);
  for (const i of [-3, 0, 2.5, 9, 14]) {
    assert.equal(tToIdx(idxToT(i, s, MIN), s, MIN), i);
  }
});

test('a ray runs forward only; an extended line runs both ways', () => {
  const a = { x: 100, y: 100 };
  const b = { x: 200, y: 100 };
  const off = (kind, px) => distTo(kind, a, b, 800, 400, px, 100);
  assert.equal(off('trend', 300), 100);
  assert.equal(off('ray', 700), 0);
  assert.equal(off('ray', 20), 80);
  assert.equal(off('extended', 20), 0);
});

test('a zero-length two-point drawing does not produce NaN', () => {
  const p = { x: 5, y: 5 };
  for (const k of DRAW_KINDS) {
    assert.ok(segments(k, p, p, 800, 400).flat().every(Number.isFinite), k);
  }
});
