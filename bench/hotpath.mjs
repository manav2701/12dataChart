// The hot path in Node: the same algorithm, the same input.
// Run: node hotpath.mjs [ticks]
//
// Typed arrays rather than objects, because an array of 4,096 `{t,o,h,l,c,v}`
// objects is the version of this that a JS engine cannot keep flat, and
// writing it that way would be benchmarking a straw man.

const TFS = [1_000, 5_000, 60_000, 300_000, 900_000, 3_600_000, 86_400_000];
const CAP = 4096;

class Ring {
  constructor() {
    this.t = new Float64Array(CAP);  // ms, as a double: exact to 2^53
    this.o = new Float64Array(CAP);
    this.h = new Float64Array(CAP);
    this.l = new Float64Array(CAP);
    this.c = new Float64Array(CAP);
    this.v = new Float64Array(CAP);
    this.head = 0;
    this.len = 0;
  }
  lastIdx() { return (this.head + CAP - 1) % CAP; }
  push(t, p, vol) {
    const i = this.head;
    this.t[i] = t; this.o[i] = p; this.h[i] = p; this.l[i] = p; this.c[i] = p; this.v[i] = vol;
    this.head = (i + 1) % CAP;
    if (this.len < CAP) this.len++;
  }
  find(t) {
    for (let k = 1; k <= this.len; k++) {
      const i = (this.head + CAP - k) % CAP;
      if (this.t[i] === t) return i;
      if (this.t[i] < t) return -1;
    }
    return -1;
  }
}

class Agg {
  constructor() {
    this.rings = Array.from({ length: 7 }, () => new Ring());
    this.late = 0;
    this.dropped = 0;
  }
  onTick(ts, price, vol) {
    for (let k = 0; k < 7; k++) {
      const tf = TFS[k];
      const slot = ts - ((ts % tf) + tf) % tf;
      const r = this.rings[k];
      if (r.len === 0) { r.push(slot, price, vol); continue; }
      const i = r.lastIdx();
      const lt = r.t[i];
      if (slot === lt) {
        if (price > r.h[i]) r.h[i] = price;
        if (price < r.l[i]) r.l[i] = price;
        r.c[i] = price;
        r.v[i] += vol;
      } else if (slot < lt) {
        const j = r.find(slot);
        if (j >= 0) {
          if (price > r.h[j]) r.h[j] = price;
          if (price < r.l[j]) r.l[j] = price;
          r.v[j] += vol;
          this.late++;
        } else this.dropped++;
      } else r.push(slot, price, vol);
    }
  }
}

const frame = new ArrayBuffer(56);
const dv = new DataView(frame);
function encodeBinary(t, o, h, l, c, v) {
  dv.setUint8(0, 2); dv.setUint8(1, 2);
  dv.setUint16(2, 0, true); dv.setUint32(4, 0, true);
  dv.setBigInt64(8, BigInt(t), true);
  dv.setFloat64(16, o, true); dv.setFloat64(24, h, true); dv.setFloat64(32, l, true);
  dv.setFloat64(40, c, true); dv.setFloat64(48, v, true);
  return 56;
}

// Protobuf wire format, hand-rolled -- no protobufjs, no .proto, no
// codegen. message Bar { int64 t = 1; double o = 2; ... double v = 6; }
// Tag byte plus varint for the timestamp; tag byte plus fixed64 per price.
const pbuf = new Uint8Array(64);
const pdv = new DataView(pbuf.buffer);
function encodeProto(t, o, h, l, c, v) {
  let p = 0;
  pbuf[p++] = 0x08;
  let x = BigInt(t);
  for (;;) {
    const byte = Number(x & 0x7fn);
    x >>= 7n;
    if (x === 0n) { pbuf[p++] = byte; break; }
    pbuf[p++] = byte | 0x80;
  }
  const vals = [o, h, l, c, v];
  for (let i = 0; i < 5; i++) {
    pbuf[p++] = ((i + 2) << 3) | 1;
    pdv.setFloat64(p, vals[i], true);
    p += 8;
  }
  return p;
}

function encodeJson(t, o, h, l, c, v) {
  return JSON.stringify({ t, o, h, l, c, v });
}

const n = Number(process.argv[2] ?? 2_000_000);
let x = 0x2545F4914F6CDD1Dn;
const M = (1n << 64n) - 1n;
const rng = () => {
  x = (x ^ (x << 13n)) & M;
  x = x ^ (x >> 7n);
  x = (x ^ (x << 17n)) & M;
  return x;
};

const tt = new Float64Array(n), tp = new Float64Array(n), tv = new Float64Array(n);
let ts = 1_700_000_000_000, price = 101_000.0;
for (let i = 0; i < n; i++) {
  ts += Number(rng() % 400n);
  price += (Number(rng() % 2000n) - 1000.0) * 0.01;
  const late = rng() % 500n === 0n;
  tt[i] = late ? ts - 90_000 : ts;
  tp[i] = price;
  tv[i] = Number(rng() % 100n) * 0.001;
}

{ // Warm-up: let the JIT see the shapes before the clock starts.
  const w = new Agg();
  for (let i = 0; i < Math.min(50_000, n); i++) w.onTick(tt[i], tp[i], tv[i]);
}

const agg = new Agg();
let t0 = process.hrtime.bigint();
for (let i = 0; i < n; i++) agg.onTick(tt[i], tp[i], tv[i]);
const aggNs = Number(process.hrtime.bigint() - t0) / n;

const r = agg.rings[2], i2 = r.lastIdx();
const bar = [r.t[i2], r.o[i2], r.h[i2], r.l[i2], r.c[i2], r.v[i2]];

let binBytes = 0;
t0 = process.hrtime.bigint();
for (let i = 0; i < n; i++) binBytes = encodeBinary(...bar);
const binNs = Number(process.hrtime.bigint() - t0) / n;

let s = '';
t0 = process.hrtime.bigint();
for (let i = 0; i < n; i++) s = encodeJson(...bar);
const jsonNs = Number(process.hrtime.bigint() - t0) / n;

let protoBytes = 0;
t0 = process.hrtime.bigint();
for (let i = 0; i < n; i++) protoBytes = encodeProto(...bar);
const protoNs = Number(process.hrtime.bigint() - t0) / n;

console.log(JSON.stringify({
  lang: 'node', ticks: n,
  agg_ns: +aggNs.toFixed(1), binary_ns: +binNs.toFixed(1), json_ns: +jsonNs.toFixed(1),
  proto_ns: +protoNs.toFixed(1),
  binary_bytes: binBytes, json_bytes: s.length, proto_bytes: protoBytes, late: agg.late, dropped: agg.dropped,
}));
