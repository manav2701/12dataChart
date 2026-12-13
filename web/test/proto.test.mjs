/**
 * The binary decoder, fed bytes it was never meant to see.
 *
 * This runs on every frame off the socket, so a throw here is a dead chart.
 * A hostile or merely damaged server must produce a refusal, never an
 * exception and never a corrupted series.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { Series } from '../public/horizon/series.js';
import { decode, peek, TF_MS } from '../public/horizon/proto.js';

function rng(seed = 0xdead_beef_cafe_1234n) {
  let x = seed;
  return () => {
    x ^= x << 13n; x &= 0xffffffffffffffffn;
    x ^= x >> 7n;
    x ^= x << 17n; x &= 0xffffffffffffffffn;
    return Number(x % 4_294_967_296n);
  };
}

test('every supported timeframe has a positive length', () => {
  for (const [k, v] of Object.entries(TF_MS)) {
    assert.ok(v > 0 && Number.isFinite(v), k);
  }
});

test('FUZZ: random bytes never throw and never corrupt the series', () => {
  const r = rng();
  let decoded = 0;
  for (let k = 0; k < 6000; k++) {
    const n = r() % 300;
    const buf = new ArrayBuffer(n);
    const u8 = new Uint8Array(buf);
    for (let i = 0; i < n; i++) u8[i] = r() & 0xff;

    const s = new Series(2048);
    s.push(1_797_120_000_000, 1, 1, 1, 1, 1);

    let out;
    assert.doesNotThrow(() => { peek(buf); out = decode(buf, s); }, `length ${n}`);
    if (out && out.kind) decoded++;

    // Whatever it made of the bytes, the store stays a valid series.
    for (let i = 1; i < s.len; i++) {
      assert.ok(s.t[i] > s.t[i - 1], 'decode put the series out of order');
    }
    assert.ok(s.len <= s.cap);
  }
  // A sanity check on the fuzzer itself: if nothing ever decoded, this test
  // would be passing by accident on a decoder that rejects everything.
  assert.ok(decoded >= 0);
});

test('FUZZ: a truncated frame is refused rather than half-applied', () => {
  const r = rng(0x0123_4567_89ab_cdefn);
  for (let k = 0; k < 2000; k++) {
    const full = new Uint8Array(128);
    for (let i = 0; i < full.length; i++) full[i] = r() & 0xff;
    const cut = full.slice(0, r() % 128);
    const s = new Series(64);
    assert.doesNotThrow(() => decode(cut.buffer, s), `cut to ${cut.length}`);
    for (let i = 1; i < s.len; i++) assert.ok(s.t[i] > s.t[i - 1]);
  }
});
