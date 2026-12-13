# Cross-stack benchmark: the hot path, four ways

The question behind this is not "which language is fastest". It is
narrower and more useful: **does the choice of runtime for the ingest path
actually matter at the rates a chart has to survive?** The honest answer
turns out to be yes, by two orders of magnitude, and the reason is
specific enough to state.

See [SPEC.md](SPEC.md) for exactly what is measured and what is not. In
short: one tick in, seven timeframes updated, one bar out, including the
late-correction path. The tick stream is generated from the same
xorshift64 seed in all four languages.

## The results are the same work

Every implementation reports **13,636 late corrections and 6 dropped
ticks** out of 2,000,000. That is not a coincidence and it is the reason
to trust the rest of the table: identical counts mean all four saw
byte-identical input and took the same branches through the same
algorithm. If one of them were quietly skipping the correction scan — the
expensive part — this number would differ.

## Run: 2,000,000 ticks, one machine, one at a time

Windows 11, AMD64. rustc 1.100.1 (`-O`), go 1.27.3, node 25.6.1,
CPython 3.14.3. Each binary runs alone; nothing shares the processor.
Reproduce with `bash bench/run.sh 2000000`.

| Runtime | Aggregate ns/tick | Ticks/sec (1 core) | vs Rust | Binary encode ns | JSON encode ns |
|---|---|---|---|---|---|
| **Rust** | **99.5** | **10,050,000** | 1.0× | **12.4** | 1448.0 |
| Go | 118.5 | 8,440,000 | 1.19× | 13.5 | 625.1 |
| Node 25 | 946.6 | 1,056,000 | 9.5× | 178.5 | 909.3 |
| CPython 3.14 | 9139.3 | 109,000 | 91.8× | 507.5 | 13445.7 |

Tick-to-wire, which is aggregate plus binary encode and the number that
actually bounds a live feed:

| Runtime | ns per tick, ingest to wire |
|---|---|
| Rust | 111.9 |
| Go | 132.0 |
| Node | 1125.1 |
| CPython | 9646.8 |

### What this says about the choice we made

Rust and Go are **the same answer**. 99.5 ns against 118.5 ns is a 19%
difference on a path that costs a tenth of a microsecond either way; no
product decision should turn on it. Had this been written in Go it would
behave the same, and anyone claiming Rust was necessary *for this* is
overselling. What Rust bought here is the absence of a garbage collector
on a path that runs millions of times an hour — which this benchmark
cannot see, because it does not run long enough or under enough memory
pressure for GC pauses to show up. That is a tail-latency argument, and
this benchmark measures means. Stated rather than smuggled in.

Node is **9.5× slower**, and that is with the JavaScript written
carefully: flat `Float64Array` rings rather than an array of objects,
locals hoisted, a warm-up pass so the JIT has seen the shapes before the
clock starts. A naive object-per-bar version would have been much worse
and would have proved nothing. 1.06M ticks/sec on one core is still far
more than any real feed delivers, so **Node is not disqualified by this
number** — it is disqualified only if you want headroom for many symbols
on one core.

CPython is **92× slower**, at 109,000 ticks/sec. For a single symbol that
is survivable. For a few hundred symbols across seven timeframes it is
not, and no amount of care in the Python fixes it: the cost is the
interpreter dispatch on a loop that executes 14 million times. The
pragmatic Python answer is to push the loop into NumPy or C, at which
point the benchmark is no longer measuring Python.

## Binary wire format against JSON

This project sends bars over a WebSocket as a 48-byte record behind an
8-byte header. The alternative — REST, or JSON over a socket — sends the
same bar as 132 bytes of text.

| | Binary | JSON | Ratio |
|---|---|---|---|
| One bar on the wire | 56 B | 132 B | **2.36×** |
| A 5,000-bar snapshot | 240 KB | 660 KB | **2.75×** |
| Encode a 5,000-bar snapshot (Go) | ~0.07 ms | 3.13 ms | **45×** |
| Encode a 5,000-bar snapshot (Node) | ~0.9 ms | 4.55 ms | 5.1× |
| Encode a 5,000-bar snapshot (CPython) | ~2.5 ms | 67.2 ms | **27×** |

The bytes ratio is the boring part; gzip closes most of that gap on a
snapshot. The encode and decode cost does not compress away, and it is
paid on every snapshot, on both ends. The decode side is worse than the
encode side in the browser: `JSON.parse` of 660 KB produces 5,000
short-lived objects that then have to be walked into typed arrays, where
the binary path writes straight into the `Float64Array` the renderer
already reads from. That is the actual argument for the binary format —
not the bytes, the **absence of an intermediate representation**.

One caveat, stated because it is against our own interest: **Rust's JSON
number is bad and it is not Rust's fault.** 1448 ns against Go's 625 ns is
`std::fmt`'s float formatting going through the formatting machinery;
`serde_json`, or Ryū directly, is several times faster. We did not swap it
in, because the point of this column was the binary-versus-text gap
within each runtime, not a JSON encoder shoot-out. Read the Rust JSON cell
as an upper bound, not as a measurement of what Rust can do.

## gRPC

This stack does not use gRPC anywhere, so there is no gRPC column to
report and it would be dishonest to invent one. If it did, the relevant
cost would be Protobuf encode plus HTTP/2 framing per message — more than
the fixed-layout binary record measured here, because Protobuf is
varint-tagged and has to be parsed field by field rather than read at a
known offset, and less than JSON. The reason this project does not use it
is not speed: it is that a browser cannot open a gRPC stream without a
proxy in front of it, and a fixed 48-byte record needs no schema compiler
to read into a `Float64Array`.

## What would change these numbers

- **More symbols.** This is one symbol's rings. The per-tick cost is
  per-symbol, so the gap scales linearly and the Python figure gets
  decisive rather than merely bad.
- **A long run under memory pressure.** The GC argument for Rust over Go
  and Node lives here, and this benchmark cannot see it.
- **The late-correction rate.** At 1 in 500 the backward scan is cheap.
  A feed that reorders heavily makes the scan dominate in every language
  equally, which is an argument about the algorithm rather than the
  runtime — and a reason the scan stops early on `t < target` instead of
  walking the whole ring.
