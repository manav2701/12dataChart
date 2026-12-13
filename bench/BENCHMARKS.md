# Cross-stack benchmark: the hot path, four runtimes, three wire formats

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

| Runtime | Aggregate ns/tick | Ticks/sec (1 core) | vs Rust | Binary encode ns | Protobuf encode ns | JSON encode ns |
|---|---|---|---|---|---|---|
| **Rust** | **96.5** | **10,360,000** | 1.0× | **11.7** | 25.0 | 1467.3 |
| Go | 123.6 | 8,090,000 | 1.28× | 14.7 | 36.9 | 675.4 |
| Node 25 | 975.8 | 1,025,000 | 10.1× | 171.7 | 718.9 | 893.8 |
| CPython 3.14 | 9524.6 | 105,000 | 98.7× | 1024.7 | 4825.0 | 15059.7 |

Tick-to-wire, which is aggregate plus binary encode and the number that
actually bounds a live feed:

| Runtime | ns per tick, ingest to wire |
|---|---|
| Rust | 108.2 |
| Go | 138.3 |
| Node | 1147.5 |
| CPython | 10,549.3 |

### What this says about the choice we made

Rust and Go are **the same answer**. 96.5 ns against 123.6 ns is a 28%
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

| | Binary | Protobuf | JSON |
|---|---|---|---|
| One bar on the wire | 56 B | **52 B** | 132 B |
| A 5,000-bar snapshot | 273 KB | **254 KB** | 645 KB |
| Encode 5,000 bars (Rust) | **0.06 ms** | 0.13 ms | 7.34 ms |
| Encode 5,000 bars (Go) | **0.07 ms** | 0.18 ms | 3.38 ms |
| Encode 5,000 bars (Node) | **0.86 ms** | 3.59 ms | 4.47 ms |
| Encode 5,000 bars (CPython) | **5.12 ms** | 24.1 ms | 75.3 ms |

**Protobuf is smaller than our format, and we are reporting that because
it is true.** 52 bytes against 56: it varint-encodes the timestamp, where
we spend a flat eight bytes on it, and it has no 8-byte channel header
because the channel is implied by the stream. Anyone claiming the binary
format was chosen to save bytes would be wrong, and the table says so.

The bytes ratio is the boring part; gzip closes most of that gap on a
snapshot. The encode and decode cost does not compress away, and it is
paid on every snapshot, on both ends. The decode side is worse than the
encode side in the browser: `JSON.parse` of 660 KB produces 5,000
short-lived objects that then have to be walked into typed arrays, where
the binary path writes straight into the `Float64Array` the renderer
already reads from. That is the actual argument for the binary format —
not the bytes, the **absence of an intermediate representation**.

One caveat, stated because it is against our own interest: **Rust's JSON
number is bad and it is not Rust's fault.** 1467 ns against Go's 675 ns is
`std::fmt`'s float formatting going through the formatting machinery;
`serde_json`, or Ryū directly, is several times faster. We did not swap it
in, because the point of this column was the binary-versus-text gap
within each runtime, not a JSON encoder shoot-out. Read the Rust JSON cell
as an upper bound, not as a measurement of what Rust can do.

## gRPC and Protobuf

An earlier draft of this file argued where Protobuf would land instead of
measuring it. That was the weakest paragraph here, so it has been
replaced by a column: `encode_proto` in all four implementations is a
hand-written encoder for

```proto
message Bar { int64 t = 1; double o = 2; double h = 3;
              double l = 4; double c = 5; double v = 6; }
```

— a tag byte plus a varint for the timestamp, a tag byte plus a fixed64
for each price, which is byte-for-byte what `prost` emits for that
message. It is hand-written rather than generated because adding a
build-time dependency in order to measure the cost of a dependency we
chose not to take would answer a different question.

The argument was right about the direction and wrong about the size:

- **Encode cost: 2.1× the fixed record in Rust** (25.0 ns against 11.7),
  2.5× in Go, **4.2× in Node** (718.9 against 171.7). Every byte has to
  be preceded by a tag and the timestamp written a septet at a time,
  where the fixed record is five stores at known offsets.
- **Size: Protobuf wins**, 52 bytes against 56. The earlier guess that it
  would sit between our format and JSON was wrong on this axis.

Neither of those is the reason this project does not use gRPC, and the
reason has not changed:

1. **A browser cannot open a gRPC stream.** `fetch` cannot read HTTP/2
   trailers, so you need gRPC-Web plus a proxy — Envoy as a second
   deploy, or `tonic-web` in-process — and gRPC-Web is server-streaming
   only, not bidirectional. The live tick path ends up back on a
   WebSocket regardless, so you run both transports instead of one.
2. **It reintroduces the intermediate representation.** A 52-byte
   Protobuf message still has to be walked field by field into the
   `Float64Array` the renderer reads from. The 48-byte record is read
   straight into it. That absence of a middle step is the whole argument
   for the format, and four bytes a bar does not buy it back.
3. **HTTP/2 flow control is a liability for market data, not a perk.**
   Being pushed back only makes a tick stream more stale. What you want
   is conflation — drop the superseded tick, keep the newest — which is
   what the aggregator does.

Where gRPC would be right: a second backend service in another language,
or outside teams generating clients against a versioned schema. Neither
is true here, which is what `ARCHITECTURE.md` said when the decision was
taken.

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
