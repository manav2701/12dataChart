# Horizon — handoff

Written 13 Dec 2026, ~00:15 Dubai, for whoever continues this.

Everything through Phase 6b is **built, tested and committed**. What follows
is the state of it, how to build it without losing an hour to this machine's
quirks, and what is left in priority order.

---

## 1. What this is

A real-time charting app for the Twelve Data hackathon (Sun 13 Dec,
12:12–19:12 Dubai, DIFC Innovation One). The brief: serve both humans and AI
agents from one live market feed, and beat TradingView on speed, clarity or
feel. **Charts are what is judged**; the backend has to serve data cleanly
but is not itself the deliverable. Demo must run in production.

Four decisions everything else follows from:

1. **The feed sends ticks, not candles.** No OHLCV stream, no bar-close
   event. The server aggregates into 7 timeframes itself.
2. **Three WebSocket connections per API key, total.** So the server owns
   the single upstream connection and fans out. Browsers never connect to
   Twelve Data.
3. **`day_volume` is cumulative**, so per-bar volume is a delta.
4. **The hackathon is on a Sunday.** Equities and forex are shut. **Crypto
   is the only live feed.**

---

## 2. Build and run

Rust **cannot be built natively on this machine**, and the cause is now
identified: **Smart App Control is on and enforcing**.

    HKLM:\SYSTEM\CurrentControlSet\Control\CI\Policy
      VerifiedAndReputablePolicyState = 1      (0 off, 1 enforced, 2 eval)

Smart App Control blocks unsigned executables with no reputation. A cargo
build script is exactly that — a freshly compiled binary nobody has ever
seen — so every proc-macro crate dies with os error 4551, in any directory,
with any target dir. Retested 13 Dec: unchanged, fails on `generic-array`.

**Do not turn it off.** It can only be disabled, never re-enabled without
reinstalling Windows, and WSL builds this project in 45 seconds cold and
under a second warm. There is nothing to gain.

Docker Desktop's Linux engine still will not start (`docker version` hangs
until killed). Not worth chasing: WSL is the same kernel without the daemon.

Everything builds in **WSL Ubuntu**.

```bash
# build (release; ~45s cold, ~3s incremental)
wsl.exe -d Ubuntu -- bash -lc 'cd /mnt/c/Users/manav/Desktop/randopm/charts/server && CARGO_TARGET_DIR=/home/manav/horizon-target cargo build --release'

# test (67 passing)
wsl.exe -d Ubuntu -- bash -lc 'cd /mnt/c/Users/manav/Desktop/randopm/charts/server && CARGO_TARGET_DIR=/home/manav/horizon-target cargo test'

# frontend (static export into web/out, which the Rust binary serves)
cd web && npm run build

# run
wsl.exe -d Ubuntu -- bash -lc 'cd /mnt/c/Users/manav/Desktop/randopm/charts/server && exec env STATIC_DIR=/mnt/c/Users/manav/Desktop/randopm/charts/web/out PORT=8080 RUST_LOG=horizon=info SYNTH_HISTORY=120000 /home/manav/horizon-target/release/horizon'
```

### Four traps that have each cost real time

- **`cargo test` does not rebuild `release/horizon`.** It builds the *test*
  binary. After editing, run `cargo build --release` and check the mtime
  against `date` before restarting. This has caused three separate
  "my fix did nothing" dead ends.
- **`pkill -f "horizon-target/.*/horizon"` kills its own shell**, because the
  bash command line contains the pattern. Never put it in the same command
  as the thing you want to run.
- **The browser caches `index.html` hard.** After a frontend rebuild,
  load `http://localhost:8080/?v=N` with a new N, or the old bundle is
  served and you will think the build failed.
- **`CARGO_TARGET_DIR` must point inside the WSL filesystem** (`/home/...`),
  not `/mnt/c`. On `/mnt/c` a build takes minutes instead of seconds.

### Environment

| | |
| --- | --- |
| `TD_API_KEY` | Twelve Data. Absent → synthetic feed, which is what has been used so far. |
| `SYMBOLS` | default `BTC/USD,ETH/USD,SOL/USD,XRP/USD` |
| `LLM_API_KEY` / `GROQ_API_KEY` | the chat brain. **Absent is a supported state** — the keyword parser answers alone. |
| `LLM_BASE` | default `https://api.groq.com/openai/v1` |
| `LLM_MODEL` | default `llama-3.3-70b-versatile` |
| `STATIC_DIR` | where `web/out` is |
| `SYNTH_HISTORY` | synthetic bars to pre-generate (120000) |

---

## 3. What exists

~6,000 lines of Rust, ~3,400 of TypeScript, 19 endpoints, 67 tests.

**Server** (`server/src/`)

| | |
| --- | --- |
| `feed/` | Twelve Data WS + REST backfill + a synthetic feed. Heartbeat 10s, 30s stale watchdog, jittered backoff. |
| `engine/aggregator.rs` | tick → 7 timeframes, zero allocation on the hot path |
| `engine/ring.rs` | preallocated `VecDeque<Bar>`, 48-byte `#[repr(C)]` bars |
| `engine/indicators.rs` | EMA, SMA, RSI, ATR, Bollinger, VWAP, MACD — mirrored in TS and cross-checked |
| `engine/state.rs` | trend, volatility percentile, regime, momentum + an English narrative |
| `engine/levels.rs` | fractal swing pivots, clustered and scored |
| `engine/horizon.rs` | 4,000-path ensembles, 3 models, quantiles, density grid, conditioning |
| `engine/calibration.rs` | 80% band coverage and CRPS, settled against what happened |
| `api/horizon.rs` hindcast | a forecast anchored N bars back, scored against the bars that followed |
| `engine/intent.rs` | the deterministic command parser |
| `engine/view.rs` | the view-command type |
| `engine/metrics.rs` | HDR-style histograms |
| `api/` | rest, ws_human (binary), sse, mcp, chat, horizon |

**Client** (`web/`) — Next.js 16 static export, served by the Rust binary.
Typed-array series, three-canvas rAF renderer, pixel-column downsampling,
`Float64Array` indicator pool.

**Endpoints** — `/health`, `/v1/symbols`, `/v1/chart/{s}`,
`/v1/chart/{s}/state`, `/v1/chart/{s}/levels`, `/v1/horizon/{s}`,
`/v1/horizon/{s}/condition`, `/v1/horizon/{s}/calibration`,
`/v1/stream/{s}`, `/v1/events`, `/v1/chat`, `/v1/view/{s}`,
`/v1/annotations` (+ DELETE), `/v1/metrics`, `/v1/metrics/reset`,
`/mcp`, `/ws`, `/openapi.json`, `/llms.txt`.

**Measured** (release, steady state, 4 symbols × 7 timeframes):

| | p50 | p99 |
| --- | --- | --- |
| tick → frame on the wire | 72µs | 176µs |
| aggregate one tick into 7 timeframes | 2µs | 11µs |
| chat turn, keyword path | 44µs | 72µs |
| market state | 72µs | 1.7ms |
| forecast, 4,000 paths + density | 7.7ms | 18ms |
| frame render, 100k bars loaded | 1.4ms | — |

---

## 4. What is left, in priority order

### Phase 7a — Live feed and deploy *(blocking; do first)*

**Nobody has ever run this against the real Twelve Data feed.** Everything so
far is the synthetic walk. This is the single biggest risk in the project.

1. Set `TD_API_KEY` and restart. Watch for: the subscribe response's
   `fails: []` array (symbols the key cannot access), heartbeat replies,
   and whether `day_volume` deltas come out sane.
2. Check the crypto symbols actually tick on a Sunday. If a symbol is dead,
   drop it from `SYMBOLS` rather than showing a frozen chart.
3. **Re-read the calibration table against the live feed.** On synthetic
   data the filtered model is *not* better than plain GBM, because the
   synthetic walk has no volatility clustering to exploit. Real crypto does.
   This number may change and the panel copy should not be contradicted by
   it. Do not claim FHS is better on stage without checking this.
4. Deploy to Fly.io. `fly.toml` is written and pinned to one machine in
   `bom` (Mumbai, closest region to Dubai), `auto_stop_machines = false`.
   Needs `fly auth login` from the user — flyctl v0.5.29 is installed but
   not on PATH. Single machine is deliberate: three-WS-connection limit
   means you cannot scale horizontally without a connection broker.
5. Verify the deployed build serves `web/out` and that SSE and WS survive
   Fly's proxy.

### Phase 7b — The chat brain *(30 min once a key exists)*

`LLM_API_KEY` in the environment is the only step. The code path is written
and compiles but **has never executed** — no key has been available. Test:

- `"what's happening right now"` → should call `get_state` and answer in
  two or three sentences.
- `"show me bitcoin on 5 minute with RSI and tell me if it looks weak"` →
  should call both `set_view` and `get_state`.
- `"what are the odds it breaks 105000 today"` → `get_forecast` with
  `touches_above`, and it must quote the calibration number.

If replies are long or contain markdown, tighten the system prompt in
`api/chat.rs::system_prompt` — it already says "no markdown, two or three
sentences", but weaker models ignore that and it may need to be blunter.
The user has a **$30 Groq plan**: cost is irrelevant (~$0.004 a question),
so prefer a stronger model — `openai/gpt-oss-120b` or Kimi K2 on Groq are
better at tool-calling than Llama 3.3 70B. Change `LLM_MODEL` only.

### Phase 7c — Frontend layout *(first pass done; polish remains)*

**Done:** the toolbar is one row with a real hierarchy — brand, symbol,
large price with the 1h change beside it, intervals as a segmented control,
and the six indicator chips collapsed into one popover that shows how many
are on. Diagnostics sit far right. The rail went 320px → 384px because a
conversation in a 320px column wraps every sentence three times. A legend
sits top-left of the plot explaining the bands, the median, the path count
and the live coverage figure, and degrades in two steps on narrow windows
(drops the sentence at 1180px, drops the median key at 900px).

**Still worth doing:**

1. **Mobile is untested and almost certainly broken.** Probably fine to
   ignore; confirm nobody will open it on a phone.
2. **The rail is not resizable.** A drag handle would be nice and is maybe
   40 minutes. Low priority.
3. **The four rail tabs could carry state badges** — an unread dot on Ask
   when an agent replies, the coverage number on Horizon.
4. **Empty states.** Switching symbol shows a blank chart for ~300ms with
   no spinner. A one-line skeleton would stop it looking broken.
5. Do not touch `lib/render/*` for layout work. The renderer takes its size
   from a `ResizeObserver` and will follow whatever the CSS does.

### Phase 7d — Demo rehearsal *(1h, do not skip)*

Five minutes, rehearsed out loud, with a stopwatch. Suggested beat sheet:

1. **(30s) The chart.** 100,000 bars, scroll and zoom. Point at the frame
   counter: 1.4ms. "That is 8% of a 60fps budget."
2. **(45s) Indicators.** Toggle RSI and MACD live. Mention they are computed
   twice — Rust for the API, TypeScript for the chart — and cross-checked,
   which is how the VWAP anchoring bug was found.
3. **(60s) Horizon.** Turn it on. 4,000 paths. Then the calibration number
   — *"71% against a nominal 80%, and we say so."*
4. **(45s) Hindcast — the strongest moment in the demo.** Hit "Test it on
   the past". The cone redraws anchored sixty bars back, *behind* the real
   candles, and the panel scores it. Say: the model saw nothing after that
   bar, and here is what actually happened inside its band. Nobody else will
   show a forecast you can check by looking at it, and nobody else will show
   one that is sometimes wrong on stage. If the window you land on scored
   badly, that is the better demo, not the worse one — say so and move on.
5. **(45s) Ask.** Speak: *"show me the five minute with RSI."* Chart changes.
   Point at `matched locally · 0ms`.
6. **(60s) The bus.** Open a terminal. `curl` a view command. The chart on
   the projector changes. Then say: same endpoint, same tool registry, and
   Claude Desktop is a client of it too.
7. **(30s) Perf tab.** Live latency from the running process. Mention the
   lock-contention bug the instrumentation caught.

The thing to lead with is **(4) and (6)** — those are the two nobody else
will have. Do not spend demo time on the aggregator or the wire protocol,
however good they are; they are not visible.

### Phase 8 — If there is time left (there will not be)

- **Replay mode.** Scrub a day of history at 60× with the forecast
  recomputing. Was in the original plan, never built. The hindcast endpoint
  now covers most of why it mattered — it already answers "was the model
  right?" without animation — so build replay only if there is spare time.
- **Swarm annotations.** Several agents annotating one chart at once,
  visibly. The write-back API exists; only a demo harness is missing.
- **Server-side Whisper.** `STT_MODEL` is already in config. Browser speech
  works and is free; this only matters if Chrome's recogniser fails in a
  loud room.
- **Multi-pane layouts**, drawing tools, alerts. All standard, none
  differentiating.

---

## 5. Things that will bite you

- **The chart's indicator ids are a grammar**: `ema20`, `sma50`, `rsi14`,
  `atr14`, `bb20_2`, `macd12_26_9`, `vwap`. The parser, the API, the MCP
  tool and the UI preset list all speak it. Change it in one place and the
  chat silently stops being able to add indicators.
- **VWAP needs a whole day of warmup**, not a fixed bar count. It is
  cumulative from the UTC day open. `Ind::warmup(tf)` handles this; if you
  add an indicator with a session anchor, add it there too.
- **Do not hold the horizon slot mutex across a simulation.** This was a
  650ms stall on the tick path (see `horizon_store.rs::backfill`).
- **Calibration anchors must be at least one horizon apart**, or you get
  136 overlapping windows reporting the same outcome and a precise-looking
  number built on one sample.
- **The GARCH recursion needs its variance ceiling.** Without it, paths run
  to 1e30. `horizon.rs::run_filtered`, capped at 25× long-run variance.
- **The main canvas is cleared by `clearMain` in the engine, not by
  `drawCandles`.** Candles used to clear it themselves, which was invisible
  while they were drawn first and silently erased the forecast the moment
  they were not.
- **`clampView` reserves forward room** for the forecast. If the cloud is
  invisible, that is the first thing to check.
- The laptop clock is on **UTC+8, not Dubai's UTC+4**.
  `Set-TimeZone -Id "Arabian Standard Time"` fixes it. WSL reports correctly;
  only Windows is wrong. Bar timestamps are UTC throughout, so this is
  cosmetic — but it will confuse you when reading logs.

---

## 6. Design positions worth defending, not quietly reversing

These look like they could be simplified. They cannot.

- **The language model is the fallback, not the path.** Keyword matching
  first, model second. This is why a chat turn is 44µs and why the demo
  survives losing the wifi.
- **A hindcast is never recorded.** Fresh ensemble, no cached slot, nothing
  fed to `Calibration`. Routing it through `HorizonSlot::forecast` would be
  less code and would let a forecast whose outcome is already known grade
  the model that made it.
- **The calibration number is shown even when it is bad.** The panel says
  "treat the band as overconfident" at 0.69. Removing that would make the
  forecast worthless, because an uncalibrated forecast is decoration.
- **Ghost paths are off by default.** They are real simulated draws and
  worth showing on request, but a jagged line crossing a smooth envelope
  turns the diagram into a scribble.
- **The cloud is drawn with Canvas2D, not WebGL.** The grid is ~10,000
  cells. A shader would be slower to write, easier to break, and no better.
- **Indicators are batch, not incremental.** Recomputing 500 bars is
  microseconds and has no drift. Incremental state is a correctness risk
  for no measurable gain.
- **MCP is hand-rolled, not `rmcp`.** It is ~375 lines and has no version
  skew with whatever the judges' client speaks.

---

# 13 Dec, 03:00 — the terminal, the platform and the avatar

## What changed

**The chart is now two charts.** `/terminal` mounts TradeCanvas (MIT) on
Horizon's own feed; `/horizon` is still Horizon's own renderer with the
forecast cone and the hindcast. Both read the same Rust engine. Nothing was
thrown away.

Counted off the running build, not a README: **25 chart types, 143
indicators, 76 drawing tools**, plus depth, tape, replay, layouts, alerts
and paper trading. `FEATURES.md` lists them by name.

**New files worth knowing about**

| file | what it is |
|---|---|
| `web/lib/feed/horizon.ts` | the DataFeed. `getBars` over REST, `subscribeBars` over the binary socket |
| `web/lib/bridge.ts` | ViewCmd → TradeCanvas. The only place `1min`→`1m` and `bb20_2`→`bb,{period,stdDev}` happen |
| `web/lib/gambit.ts` | the palette. One hue, plus three candle schemes |
| `web/components/Terminal.tsx` | the widget. `onReady` replaces the old `window` global |
| `web/components/Avatar.tsx` | the cat, with seven states |
| `web/components/Assistant.tsx` | mic + chat dock, drives the chart through the bridge |

**The engine gained paging.** `Ring::before(t, n)` returns the bars older
than `t`, exclusive. Exclusive matters: include the anchor and the chart
stutters every time it pages. There is a test for exactly that.

## Traps this session found

1. **Next static export writes `terminal.html`, not `terminal/index.html`.**
   ServeDir then falls through to the SPA index and you get the old page
   while swearing the build worked. Fixed with `trailingSlash: true`.

2. **The stale binary bites again.** `cargo test` does not rebuild
   `release/horizon`. Paging looked broken for ten minutes because the
   running server predated the change. `cargo build --release`, then
   restart, every time.

3. **TradeCanvas needs enum-constrained tool schemas.** Unconstrained, a
   model emits `15m`, `ETH`, `"Bollinger Bands"`. With `enum` on the
   parameter it emits `15min`, `ETH/USD`, `bb20_2` — our exact grammar.
   This applies to the Gemini Live tools too.

4. **`fly apps create horizon` fails: the name is taken globally.** The app
   is `horizon-charts`, and `fly.toml` says so.

## Gemini Live, proven on the real key

Tested end to end, not read about:

```
setup complete        609ms
tool call (correct)  1030ms   {"symbol":"ETH/USD","interval":"15min","indicators":["bb20_2"]}
first audio          1734ms   (1125ms after the question)
5.0s of speech, voice "Puck"
```

`gemini-3.8-live` is available on the key, and **function calling worked** —
the forum reports of 1008 errors are against older native-audio previews.
`gemini-4-live` is also on the key and untested.

The dock currently uses the browser's own speech recognition, which is free
and works offline from Gemini. Swapping it for Live is a contained job:
capture 16kHz PCM, stream it up the socket, play the 24kHz PCM back, and
route `toolCall` through `lib/bridge.ts`, which already does the applying.

## Left undone, deliberately

- **The Horizon cone is not on the pro terminal.** The overlay plugin API
  works (verified: a plugin draws on the main layer), but `viewport.visibleRange`
  is in **bar indices**, the price axis eats 72px that `chartRect` excludes,
  and a forecast extends past the last bar — so it needs right-margin
  handling and a refetch on every pan. An hour, not ten minutes. Horizon
  remains excellent on its own page.
- **The feed still serves one real symbol.** Per Twelve Data's docs this is a
  *trial symbol whitelist*, not a count limit: Pro and above lift it. The
  paid key should fix symbols, the 8-credit cap, and very likely the
  minute-aligned timestamps too. **It will not fix crypto volume** — the
  same free key returns volume for AAPL and not for BTC/USD, so it is the
  asset class, not the plan.
- `getAvailableIndicators()` lists 143 ids; `lib/bridge.ts` maps the common
  dozen explicitly and passes the rest through. A command naming an exotic
  indicator will mostly work and occasionally no-op.
