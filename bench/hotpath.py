"""The hot path in Python: the same algorithm, the same input.

Run: python hotpath.py [ticks]

Written the way a competent Python author would write it for speed --
flat `array` storage rather than objects, locals hoisted out of the loop,
`struct.pack_into` into a preallocated buffer -- because a deliberately
naive version would prove nothing. It is still Python.
"""

import json
import struct
import sys
import time
from array import array

TFS = (1_000, 5_000, 60_000, 300_000, 900_000, 3_600_000, 86_400_000)
CAP = 4096


class Ring:
    __slots__ = ("t", "o", "h", "l", "c", "v", "head", "len")

    def __init__(self):
        z = [0.0] * CAP
        self.t = array("d", z)
        self.o = array("d", z)
        self.h = array("d", z)
        self.l = array("d", z)
        self.c = array("d", z)
        self.v = array("d", z)
        self.head = 0
        self.len = 0

    def push(self, t, p, vol):
        i = self.head
        self.t[i] = t
        self.o[i] = self.h[i] = self.l[i] = self.c[i] = p
        self.v[i] = vol
        self.head = (i + 1) % CAP
        if self.len < CAP:
            self.len += 1

    def find(self, t):
        tt = self.t
        for k in range(1, self.len + 1):
            i = (self.head + CAP - k) % CAP
            if tt[i] == t:
                return i
            if tt[i] < t:
                return -1
        return -1


class Agg:
    __slots__ = ("rings", "late", "dropped")

    def __init__(self):
        self.rings = [Ring() for _ in range(7)]
        self.late = 0
        self.dropped = 0

    def on_tick(self, ts, price, vol):
        for k in range(7):
            tf = TFS[k]
            slot = ts - ts % tf
            r = self.rings[k]
            if r.len == 0:
                r.push(slot, price, vol)
                continue
            i = (r.head + CAP - 1) % CAP
            lt = r.t[i]
            if slot == lt:
                if price > r.h[i]:
                    r.h[i] = price
                if price < r.l[i]:
                    r.l[i] = price
                r.c[i] = price
                r.v[i] += vol
            elif slot < lt:
                j = r.find(slot)
                if j >= 0:
                    if price > r.h[j]:
                        r.h[j] = price
                    if price < r.l[j]:
                        r.l[j] = price
                    r.v[j] += vol
                    self.late += 1
                else:
                    self.dropped += 1
            else:
                r.push(slot, price, vol)


HDR = struct.Struct("<BBHI")
BODY = struct.Struct("<qddddd")


def main():
    n = int(sys.argv[1]) if len(sys.argv) > 1 else 300_000

    x = 0x2545F4914F6CDD1D
    M = (1 << 64) - 1

    def rng():
        nonlocal x
        x = (x ^ (x << 13)) & M
        x ^= x >> 7
        x = (x ^ (x << 17)) & M
        return x

    tt = array("q", [0]) * 0
    tp = array("d")
    tv = array("d")
    tt = array("q")
    ts = 1_700_000_000_000
    price = 101_000.0
    for _ in range(n):
        ts += rng() % 400
        price += (rng() % 2000 - 1000.0) * 0.01
        late = rng() % 500 == 0
        tt.append(ts - 90_000 if late else ts)
        tp.append(price)
        tv.append(rng() % 100 * 0.001)

    warm = Agg()
    for i in range(min(50_000, n)):
        warm.on_tick(tt[i], tp[i], tv[i])

    agg = Agg()
    on_tick = agg.on_tick
    t0 = time.perf_counter_ns()
    for i in range(n):
        on_tick(tt[i], tp[i], tv[i])
    agg_ns = (time.perf_counter_ns() - t0) / n

    r = agg.rings[2]
    i2 = (r.head + CAP - 1) % CAP
    bar = (int(r.t[i2]), r.o[i2], r.h[i2], r.l[i2], r.c[i2], r.v[i2])

    buf = bytearray(56)
    t0 = time.perf_counter_ns()
    for _ in range(n):
        HDR.pack_into(buf, 0, 2, 2, 0, 0)
        BODY.pack_into(buf, 8, *bar)
    bin_ns = (time.perf_counter_ns() - t0) / n

    keys = ("t", "o", "h", "l", "c", "v")
    t0 = time.perf_counter_ns()
    for _ in range(n):
        s = json.dumps(dict(zip(keys, bar)), separators=(",", ":"))
    json_ns = (time.perf_counter_ns() - t0) / n

    # Protobuf wire format, hand-rolled -- no protobuf package, no .proto,
    # no codegen. message Bar { int64 t = 1; double o = 2; ... double v = 6; }
    # Tag byte plus varint for the timestamp; tag byte plus fixed64 per price.
    F64 = struct.Struct("<d")
    pb = bytearray(64)
    t0 = time.perf_counter_ns()
    for _ in range(n):
        p = 0
        pb[p] = 0x08
        p += 1
        x = bar[0]
        while True:
            byte = x & 0x7F
            x >>= 7
            if x == 0:
                pb[p] = byte
                p += 1
                break
            pb[p] = byte | 0x80
            p += 1
        for i in range(5):
            pb[p] = ((i + 2) << 3) | 1
            p += 1
            F64.pack_into(pb, p, bar[i + 1])
            p += 8
        proto_len = p
    proto_ns = (time.perf_counter_ns() - t0) / n

    print(json.dumps({
        "lang": "python", "ticks": n,
        "agg_ns": round(agg_ns, 1), "binary_ns": round(bin_ns, 1),
        "json_ns": round(json_ns, 1),
        "proto_ns": round(proto_ns, 1),
        "binary_bytes": len(buf), "json_bytes": len(s),
        "proto_bytes": proto_len,
        "late": agg.late, "dropped": agg.dropped,
    }))


if __name__ == "__main__":
    main()
