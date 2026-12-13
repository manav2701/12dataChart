<div align="center">

<img src="web/public/brand/mark.svg" width="88" alt="Horizon">

# Horizon

**Look Beyond the Line**
A new age of exploring financial charts

A charting engine built from scratch, for two readers at once:
a person looking at a screen, and an AI agent reading the same data.

[**Live site**](https://horizon-charts.fly.dev) &middot; [Terminal](https://horizon-charts.fly.dev/terminal/) &middot; [Benchmarks](https://horizon-charts.fly.dev/bench/) &middot; [Architecture sheet](https://horizon-charts.fly.dev/docs/architecture.html)

Built by **Manav Mehta** for the Twelve Data hackathon.

</div>

<img src="docs/img/home.jpg" alt="The Horizon landing page">

---

## What this is, in plain words

Most charting libraries draw a picture and stop there. If you want to know
*why* a candle looks odd, or hand the chart to an AI assistant, you are out
of luck: all you have is pixels.

Horizon draws the chart **and** answers questions about it. Same numbers,
two doors. A human opens the terminal. An agent asks the JSON API and gets
the exact values, not a screenshot to squint at.

No charting library is used anywhere. No Chart.js, no TradingView
Lightweight Charts, no uPlot, no D3. The renderer is our own code on a plain
HTML canvas. The whole web app has exactly three dependencies: `next`,
`react`, `react-dom`.

<img src="docs/img/terminal.jpg" alt="The Horizon terminal: live candles, indicators and the unusual-ness readout">

---

## What it does

| | |
|---|---|
| **Live charts** | Real Twelve Data prices over a WebSocket. 100,000 bars pan at 60 fps. |
| **Forecast** | A band of likely prices that **scores itself** against bars it never saw. |
| **Automations** | "Tell me when BTC crosses X." Evaluated on the server, fires on its own. |
| **Agent API** | The whole chart as JSON, over MCP, so an assistant can read it exactly. |
| **Replay** | Walk history forward bar by bar, with no lookahead. |
| **Chaos mode** | Break the feed on purpose and watch it recover. |

---

## System design

Three layers that do not know about each other. That is the whole idea, and
it is what makes the engine portable to Flutter or anywhere else.

```
         Twelve Data                         what the code is
    (REST history + WS ticks)
             |
             v
  +----------------------+
  |  trait TickSource    |   swap the feed without touching anything else
  +----------------------+   (live, synthetic, replay all satisfy it)
             |
             v
  +----------------------+
  |  aggregator          |   one tick -> seven timeframes, at once
  |  ring buffers x7     |   fixed memory, preallocated, never grows
  |  store               |   48-byte bars, parallel arrays
  +----------------------+
       |            |
       v            v
  indicators     forecast + "how unusual"
       |            |
       +-----+------+
             |
     +-------+--------+
     |                |
     v                v
  binary /ws      JSON + MCP
   8-byte          exact values
   header          for agents
     |                |
     v                v
  BROWSER           AGENT
```

**Why three layers.** Chart state (which symbol, which timeframe, where you
are scrolled) knows nothing about drawing. The data and time maths is pure
and runs under Node with no browser at all, which is how it is tested. Only
the last layer touches a canvas. Port that one layer and the rest follows.

**Rendering.** Three stacked canvases, separated by how often each changes:
a static background, the series itself, and an effects layer for the
crosshair. One `requestAnimationFrame` loop behind dirty flags, so a moving
crosshair never redraws 100,000 candles.

**The wire.** An 8-byte binary header, `[type][timeframe][symbol][sequence]`,
then the payload. 56 bytes a bar against JSON's 132. Every channel carries
its own sequence number, so a gap is detected and repaired with a snapshot
instead of guessed at.

**When the feed misbehaves.** Duplicates are dropped, out-of-order ticks are
corrected in place, gaps trigger a resync, and a disconnect reconnects with
backoff. All of it is testable on demand through chaos mode.

### The stack

- **Server** — Rust, Tokio, Axum. 0 lines of `unsafe`. 115 tests.
- **Web** — Next.js static export, 3 dependencies, 42 tests.
- **Deploy** — Fly.io, single machine, Frankfurt.

---

## Results

Measured in a real browser, not estimated. Run them yourself at
[`/bench/`](https://horizon-charts.fly.dev/bench/) — the page loads each
rival library from a CDN and times it on your machine.

**100,000 candles, first paint**

| Engine | Build + paint | Pan fps | Worst frame |
|---|---|---|---|
| **Horizon** | **32 ms** | **60** | **39 ms** |
| Lightweight Charts | 612 ms | 59 | 41 ms |
| ECharts | 467 ms | 50 | 66 ms |

**100,000 points, line**

| Engine | Build + paint | Pan fps | Worst frame |
|---|---|---|---|
| **Horizon** | **25 ms** | **60** | **36 ms** |
| uPlot | 36 ms | 59 | 51 ms |
| Chart.js | 97 ms | 29 | 56 ms |
| Dygraphs | 170 ms | 42 | 258 ms |

**The ingest hot path, same algorithm written four times** (2,000,000 ticks,
nanoseconds per tick). All four agree on 13,636 late corrections and 6
dropped, which is how we know they do the same work.

| | Rust | Go | Node 25 | CPython 3.14 |
|---|---|---|---|---|
| Aggregate | **96.5** | 123.6 | 975.8 | 9524.6 |
| Encode (binary) | **11.7** | 14.7 | 171.7 | 1024.7 |

**Live, in production:** tick to wire, median **2.5 µs**.

### Two results that went against us

We are reporting these because they are true.

1. **Protocol Buffers are smaller than our format** — 52 bytes a bar against
   our 56. We kept the fixed layout because it decodes without an
   intermediate object, but the byte-count argument is not ours to make.
2. **Giving an agent structured JSON costs more tokens than an image** —
   1,086 against 504 for a screenshot of the same 60 bars. The case for
   structured access is **precision**, not cost: a chart image cannot be
   read closer than one pixel, which on a 630-pixel plot is a real price
   difference of about $0.98. The JSON answers exactly.

### Does the forecast actually work

It is checked against reality, continuously. Over 121 scored forecasts, on
bars the model never saw:

- **79% of real prices landed inside the 80% band.** Close to honest.
- Mean CRPS 0.357% of price; the median forecast is off by 0.48%.

Three models are scored side by side (filtered bootstrap, block bootstrap,
GBM-EWMA) and all three land within 0.01 of each other.

---

## Running it

```bash
# server (needs TD_API_KEY in server/.env)
cd server && cargo run --release

# web
cd web && npm install && npm run dev
```

Set `FEED=synthetic` to run with no API key at all.

```bash
cd server && cargo test --release    # 115 tests
cd web && npm test                   # 42 tests
```

**Prove it cleans up after itself:** open
[`/selftest/`](https://horizon-charts.fly.dev/selftest/) and mount and
destroy the chart 25 times. It counts every frame, interval, listener,
socket and canvas, and reports what is left behind. The answer is nothing.

---

## Repository

```
server/   Rust: feed, aggregation, store, indicators, forecast, API
web/      Next.js: the engine, the terminal, the benchmarks
bench/    the same hot path in Rust, Go, Node and Python
paper/    the IEEE write-up, horizon.tex
docs/     architecture sheet and screenshots
```
