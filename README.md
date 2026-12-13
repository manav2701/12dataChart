# Aether

A charting engine written from scratch, and a Rust server that feeds it.

No charting library. `web/package.json` has three dependencies — `next`,
`react`, `react-dom` — and the chart core imports none of them. The page
at **`/plain/`** is one HTML file with no framework and no bundler,
running the same engine as the main terminal. It exists because a claim
of portability that cannot be demonstrated is just a paragraph.

---

## The shape of it

Three layers, and the boundary between them is enforced by what each one
is allowed to import.

| layer | files | knows about |
|---|---|---|
| **core** | `lib/series.ts`, `lib/indicators.ts` | numbers. No DOM, no canvas. Runs in Node. |
| **render** | `lib/render/layers.ts`, `lib/render/styles.ts` | a 2D context and a rectangle. No events, no element lookups. |
| **host** | `lib/render/engine.ts`, `lib/transport.ts` | the DOM: canvases, `ResizeObserver`, pointers, the socket. |

A port to another platform — the Flutter question — replaces the host
layer and the drawing primitives. The core is arithmetic over typed
arrays and moves unchanged; `layers.ts` is `moveTo`/`lineTo`/`fillRect`
against a `Path`-like object, which every canvas API in every language
has. Nothing in the geometry (`idxToX`, `priceToY`, `niceStep`,
visible-window culling) is browser-specific.

## The API

Five calls, which is the whole integration. Taken verbatim from
`public/plain/index.html`:

```js
import { Series }      from '/aether/series.js';
import { ChartEngine } from '/aether/render/engine.js';
import { Feed }        from '/aether/transport.js';

const series = new Series(200_000);                  // ring, preallocated
const chart  = new ChartEngine(host, series, 60_000); // host element, bar ms
const feed   = new Feed(series, {
  onFrame:  (d) => chart.onData(!!d.appended),
  onStatus: (s) => {},
  onHealth: (h) => {},                                // gaps, resyncs, reconnects
});
feed.subscribe('BTC-USD', '1min');

// later
feed.close();
chart.destroy();
```

### Series — the data layer

```
new Series(capacity)
  .push(t, o, h, l, c, v)        append
  .upsert(t, o, h, l, c, v)      apply a bar wherever in time it belongs
  .indexAt(ms)      -> index     binary search
  .lastClose()      -> number
  .clear()
  .len, .t, .o, .h, .l, .c, .v   parallel Float64Arrays
  .corrections, .rejected        late bars applied, and refused
```

Bars are never objects. 100,000 bars as JS objects is ~30 MB of heap and
a collection pause mid-pan; as six `Float64Array`s it is 4.8 MB and no
pauses.

### ChartEngine — the host layer

```
new ChartEngine(hostElement, series, timeframeMs)
  .setChartType(type)      candlestick hollowCandle heikinAshi bar
                           line stepLine area baseline
  .setTimeframe(ms)
  .setIndicators(specs)
  .setAnnos(list) .addAnno(a)
  .showLast(ms) .showRange(from, to) .resetView()
  .visibleRange() -> {first, last}
  .onStats = (s) => {}     fps, bars, visible, drawMs
  .destroy()
```

Resizing is automatic — the engine owns a `ResizeObserver` on the host —
so there is no `resize()` to forget to call.

### Feed — the socket

```
new Feed(series, handlers)
  .subscribe(symbol, timeframe, limit?)
  .stats() -> {gaps, resyncs, reconnects, expect}
  .close()
setApiBase(url)     when the data server is not the page's origin
```

### destroy()

`destroy()` cancels the animation frame, disconnects the
`ResizeObserver`, drops the theme subscription and removes all three
canvases, which takes their listeners with them. `Feed.close()` clears
the pending reconnect timer and detaches the socket handlers before
closing, so a close cannot schedule a reopen.

**`/selftest/` proves it.** It patches `requestAnimationFrame`, the
timers, `window.addEventListener` and `WebSocket`, mounts and tears the
whole stack down 25 times, and reports the balance. 50 frames, 25
listeners, 25 sockets, 75 canvases — all released.

## Correctness on a live feed

**Sequence numbers are per channel**, where a channel is one (symbol,
timeframe). A single global counter is useless to a client that filters:
watching BTC on the minute it would see 7, 23, 41, 88 and could not tell
discarded frames from lost ones. Per channel, consecutive means
consecutive and a jump is a real loss.

**A gap is repaired by re-reading, not by guessing.** On a detected gap,
or on a `RESYNC` frame from the server, the client re-subscribes and
takes a fresh snapshot. The snapshot is authoritative; a chart patched by
inference is worse than one redrawn.

**The snapshot reads its sequence before its bars**, so a frame landing
between the two is re-sent rather than lost. Bar updates are upserts
keyed on timestamp, so a duplicate changes nothing.

**Late data is applied, not dropped.** A tick arriving after its bar has
closed is written into the bar it belongs to and re-broadcast — it
extends the high and low and adds its volume, but does *not* move the
close, because the close is the last trade by time and a straggler is by
definition not that trade. A bar older than anything still held is
counted rather than silently discarded.

**Duplicates are free.** Every operation is idempotent: applying the same
frame twice leaves the chart identical.

## Rendering

Canvas 2D, three layers — background (grid, axes), main (bars,
indicators, forecast), effects (crosshair, annotations) — each with its
own dirty flag and one shared `requestAnimationFrame`. A crosshair move
repaints one canvas, not three.

Only the visible window is touched. Below about 1.25 pixels per bar the
renderer switches to per-pixel-column aggregation, so the path cost is
linear in **screen width** rather than in bar count: panning 100,000 bars
costs what panning 2,000 costs.

Heikin-Ashi derives its values for the visible window only, warmed up
over the preceding 32 bars. The transform is a first-order filter with a
factor of a half, so a seed that far back is wrong by about one part in a
billion by the time it reaches the screen.

## Data hygiene

The raw series is reachable only by code that imports the module that
holds it. There is no global handle, nothing on `window`, nothing stashed
in a DOM attribute. An earlier build published `window.__aether` for
console debugging; it exposed the engine, the socket and all 200,000
bars to anything running on the page, and it is gone.

What cannot be protected client-side: every bar the chart draws was sent
to the browser, so it can be read from memory or off the socket by anyone
who controls the page. The honest mitigations are server-side — the
window is bounded, history is paged rather than shipped whole, and the
API is per-symbol — not a claim that the bytes are secret once delivered.

## Why not an existing library

| | why not |
|---|---|
| **Lightweight Charts** | No built-in indicators ([#127](https://github.com/tradingview/lightweight-charts/issues/127)); a marker cannot sit at an exact price without a transparent dummy series ([#1808](https://github.com/tradingview/lightweight-charts/issues/1808)); marker performance degrades on large sets. |
| **uPlot** | Genuinely fast and genuinely small, but it is a line plotter. No OHLC primitive, no crosshair-with-OHLC readout, no bar-space panning. |
| **ECharts / Highcharts Stock** | Hundreds of kilobytes and an options object as the API. Rendering a candle means configuring a generic chart to look like one. |
| **D3** | A toolkit, not a chart. You would write everything here anyway, plus a layer of selections. |
| **Chart.js** | Object-per-point. The heap and the collection pauses are the problem we are avoiding. |

And the brief forbids all of them, which settles it.

## The server

Rust, Tokio, Axum. Ticks arrive on a WebSocket from Twelve Data, become
OHLCV in preallocated rings across seven timeframes, and leave as 48-byte
binary frames. No JSON on the hot path, no garbage collector in the tail.
Measured p99 tick-to-wire: **72 µs**. `0 unsafe`.

There is no database. Market data here is a bounded window of recent bars
with a known upper bound — putting it in Postgres would add a network
hop, a serialisation step and a GC-free guarantee we would then lose, to
store something that fits in 48 bytes a bar.

History is paged: one `time_series` request caps at 5,000 rows, which on
the minute is three and a half days. Every symbol we carry trades around
the clock, so page N ends exactly N×5,000 intervals back and the pages
are independent — eight fetched at once, plus the hourly and daily series
pulled directly rather than rolled up from a three-day window. BTC boots
with 39,998 minutes, 5,000 hours and 3,395 days.

## Beyond a standard chart

**Horizon** — a forecast as a density of 4,000 bootstrap paths rather
than a line, with GARCH(1,1) volatility carried forward, and conditional
filtering ("show only the paths that take out this level first").

**Hindcast** — the same model re-run from a point in the past where the
answer is known, scored against what happened. 0.798 coverage on a
nominal 80% band; 0.725 on the harder terminal step, shown next to it,
because a calibration figure you only quote when it flatters you is not a
calibration figure.

**Synchronised multi-timeframe replay.** The highest-scoring request we
found anywhere (231 points, asked for in 2022, still unbuilt): step
through history and watch the minute, five-minute and fifteen-minute
charts advance together on one clock.

The part every half-implementation gets wrong is lookahead. At replay
time T, partway through a fifteen-minute period, that pane must show the
bar *as it looked at T* — high and low only as far as price has actually
travelled. Show the finished bar and you are showing the answer while
asking someone to guess; they will think they read the move correctly,
when they read the future.

So the coarse panes are never taken from the server's stored coarse
bars, though it has them and it would be faster. They are rebuilt from
the minute series truncated at T, which makes lookahead unrepresentable
rather than merely avoided. Verified against the server's own data: at
six minutes into a known period the rebuilt bar's open matches to the
cent, and its high is 47,736.76 against the finished 47,751.82.

**How unusual is this bar?** Not "the range was 33.45", which means
nothing alone, but where that sits against what this bar is normally
like. The comparison is against **the same time of day**, not a trailing
average: markets have a shape to the day, and a trailing window calls
every quiet overnight bar suspiciously calm and every ordinary morning
bar an event, so the reading is loudest exactly when it is least
informative. Falls back to a trailing window when there is too little
history, and says which it used. Volume is read when a feed carries it
and reports `not in this feed` when it does not, because every crypto
pair on Twelve Data returns zero and a percentile over a column of zeros
would be a confident-looking lie.

**An agent can drive the screen.** Voice, `/v1/chat`, an MCP tool or a
bare `curl` all end at the same broadcast, and the chart moves for
everyone watching it. An agent asking for a tool the renderer does not
have is told so by name rather than quietly given a trend line.

## Running it

```
cd server && cargo run --release        # :8080, synthetic feed
cd web && npm test                      # the core, on Node's own runner
```

With `TD_API_KEY` set it uses the real Twelve Data feed. `web/` builds a
static export; `STATIC_DIR` points the server at it.

- `/terminal/` — the full terminal
- `/plain/` — the same engine, no framework, no build step
- `/replay/` — three timeframes, one clock, no lookahead
- `/horizon/` — the forecast view
- `/selftest/` — the teardown receipt
- `/llms.txt`, `/openapi.json`, `/mcp` — for agents
