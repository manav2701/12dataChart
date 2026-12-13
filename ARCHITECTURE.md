# Horizon — build plan

Twelve Data hackathon. Solo, online, demo from production.

**Clock.** In person at DIFC, Dubai (UTC+4). Official window is **12:12 → 19:12 Sunday 13 Dec**. Right now it is **Sat 12 Dec, 08:20**. Runway to freeze: **~35 hours wall clock, ~25 working hours after sleep and meals.**

> Note: this laptop's timezone is set to UTC+8, so `date` reads 4 hours fast. Fix it (`Set-TimeZone -Id "Arabian Standard Time"`) before you start, or every log line and every bar timestamp you eyeball during debugging will be wrong by four hours and you will chase it for an hour at 02:00.

That is three and a half times the official 7 hours, which is why this plan is more ambitious than the brief assumes. Build the generic engine today; bend it to the real task tomorrow at 16:12. Phases 1–5 are infrastructure that any charting task needs — keep them task-agnostic so nothing has to be thrown away when the brief lands, and be ready to say plainly which parts were pre-built if anyone asks.

---

## 0. Four facts that drive every decision

**0.1 — It is a weekend. Only crypto ticks.**
Equities are shut both days. Forex closed Friday 17:00 ET and does not reopen until Sunday 17:00 ET — which is **02:00 Monday Dubai**, i.e. after the freeze. So for the entire build *and* the entire demo, crypto is the only live feed you have. A chart of `AAPL` is a flat line, today and tomorrow.
→ Primary symbols are `BTC/USD`, `ETH/USD`, `SOL/USD`, `XRP/USD`.
→ Everything else is served by the **replay engine** (historical bars pushed through the same pipeline at 1x–500x). Replay is not a fallback you apologise for — present it as *Time-Warped Replay*, a feature. It also makes your demo deterministic, which is worth a lot when the venue wifi is bad.

**0.2 — The feed is ticks, not candles.**
```json
{"event":"price","symbol":"BTC/USD","currency":"USD","exchange":"Coinbase",
 "type":"Digital Currency","timestamp":1592249566,"price":342.0157,"day_volume":27631112}
```
Some instruments add `bid`/`ask`. There is **no OHLCV stream and no bar-close event**.
→ Multi-timeframe aggregation is your backend's job. This is the real reason for Rust: one tick must update 7 timeframes, ~12 indicator states, a signal engine and a fan-out, in microseconds, at every tick.
→ `day_volume` is **cumulative for the day**, not per-tick. Per-bar volume = `day_volume_now − day_volume_at_bar_open`. Resets at the session boundary. Getting this wrong makes every volume bar garbage — handle it on line one of the aggregator.

**0.3 — 3 WebSocket connections per API key, total.**
A 4th connection silently closes an older one. So:
- Browsers never connect to Twelve Data. One process holds one upstream socket.
- **No autoscaling, no multi-instance, no serverless.** One long-lived machine. Set `min_machines_running = 1`, `auto_stop_machines = false`.
- Budget your 3: 1 production, 1 local dev, 1 spare. If you leave `cargo watch` running you will knock production off the feed and not notice.

**0.4 — Credits are per-minute.**
`/time_series` = 1 credit/symbol, max `outputsize=5000`, intervals `1min 5min 15min 30min 45min 1h 2h 4h 8h 1day 1week 1month`. Prices come back as **strings**, newest-first by default (`order=desc`).
→ Backfill each symbol **once** at boot, cache in memory, never refetch. Use `POST /batch` to pull all symbols in one round trip. Watch `/api_usage` for `plan_limit`.
→ Note the WS only gives you Pro-level symbol access on Pro/Venture. On Basic/Grow you get 1 connection, 8 symbols, trial list only. Confirm which key you're issued at 12:12.

---

## 1. Product: what you're actually building

**Horizon** — one chart, two first-class consumers.

Scope locked to four things, in this order. If you're behind, you cut from the bottom.

| | Human sees | Agent gets |
|---|---|---|
| **Core chart** | 60fps candles, instant pan/zoom over 100k bars, indicators | `GET /v1/chart/{sym}` — the exact series on screen, plus viewport |
| **Echo (narrative)** | A living sentence under the chart: *"BTC broke 4h range high on 2.3x volume"* | `GET /v1/chart/{sym}/state` — structured regime, levels, signals + that sentence |
| **Swarm (annotations)** | Floating marks from micro-analysts, fading in/out | `GET`/`POST /v1/chart/{sym}/annotations` — agents read *and write* onto the chart |
| **Horizon (futures)** | A probability cloud and ghost paths to the right of the last candle | `GET /v1/horizon/{sym}` — the full forward distribution + a calibration score |

Horizon is the extra 17 hours buying you something. It merges three of your concepts — Quantum Probability Cloud, Branching Futures, and Time-Warped Replay — into one coherent feature instead of three competing gimmicks: the cloud *is* the simulated ensemble, the ghosts *are* representative draws from it, and replay is what proves it was ever right. Section 7 specifies it.

Two things win this:
1. **An agent writes an annotation and it appears on the human's screen within 50ms.** One shared surface, two renderings.
2. **Horizon scores its own forecasts in public.** Every chart that draws a forecast hides whether it was right. Yours shows a rolling coverage number on screen. That single honesty move separates you from everything else in the room.

Cut list, in order: voice → organism → weather → ghost paths (keep the cloud) → narrative polish. Candle smoothness is never on the cut list.

---

## 2. Stack verdict

Your diagram, corrected:

```
Twelve Data WS (ticks) ──┐
Twelve Data REST (hist) ─┤
Replay source ───────────┴──► [ RUST: one binary, one process ]
                                 ingest → aggregate → indicators → signals → narrative
                                 │
                 ┌───────────────┼────────────────┬──────────────────┐
                 ▼               ▼                ▼                  ▼
          WS /ws (binary)   WS /agent (JSON)   REST /v1/*        SSE /v1/stream
          browser           agents             agents            agents
                 │
                 └── same binary also serves the static Next.js export
```

**Drop gRPC/Tonic and the separate API gateway.** Reasons, concretely:
- A gateway is a second deploy, a second failure mode, and a second hop of latency, to move bytes between two things you wrote.
- Protobuf codegen (`tonic-build`, `prost`, `build.rs`) is ~40 minutes of your 420, and it buys nothing: there is no second service and no polyglot consumer.
- Your in-memory bar store cannot be shared across a process boundary anyway — splitting it forces you to serialise state you currently just read behind a lock.

Use gRPC only if you end up with a second service in a different language. You won't.

**Drop Postgres/TimescaleDB for the hot path.** 5000 bars × 48 bytes × 7 timeframes × 10 symbols ≈ 17 MB. It fits in RAM with room to spare. A database on the tick path is a liability, not a feature. If you want durability for annotations, append JSONL to disk and reload at boot — 20 lines of code. Add Neon only if you genuinely need annotations to survive a redeploy *and* you have spare time at 18:00.

**Final stack**
- Backend: Rust, `tokio`, `axum`, `tokio-tungstenite`, `reqwest`, `parking_lot`, `bytes`, `serde`, `tracing`, `tower-http`
- Frontend: Next.js static export, TypeScript, **no charting library** — your own Canvas2D renderer, plus one WebGL2 layer for the cloud/ghosts
- Deploy: Fly.io, one machine, Rust binary serves the frontend too

**On charting libraries.** `lightweight-charts` is excellent but it's TradingView's own code — you cannot claim to beat TradingView with it, and it won't render a probability cloud. `@luxalgo/vela` is WebGL2 and Apache-2.0 but it's an unfamiliar API with a watermark on official builds; learning it under a 7-hour clock is a bad trade. Write the renderer. A visible-slice Canvas2D candle renderer is ~250 lines and handles 100k bars at 60fps, because you only ever draw the ~400 candles on screen.

---

## 3. Repo structure

```
charts/
├─ README.md
├─ ARCHITECTURE.md
├─ fly.toml
├─ Dockerfile
├─ .env.example                    # TD_API_KEY=...
│
├─ server/
│  ├─ Cargo.toml
│  └─ src/
│     ├─ main.rs                   # boot, wire everything, axum serve
│     ├─ config.rs                 # env, symbol list, timeframes
│     ├─ bus.rs                    # broadcast channels, per-symbol topics
│     │
│     ├─ feed/
│     │  ├─ mod.rs
│     │  ├─ source.rs              # trait TickSource  <-- swap at 12:12
│     │  ├─ twelvedata_ws.rs       # upstream socket, heartbeat, reconnect
│     │  ├─ rest.rs                # /batch backfill, /quote
│     │  └─ replay.rs              # historical bars -> synthetic ticks
│     │
│     ├─ model/
│     │  ├─ bar.rs                 # #[repr(C)] Bar, 48 bytes
│     │  ├─ tick.rs
│     │  └─ symbol.rs              # SymbolId(u16) interning
│     │
│     ├─ engine/
│     │  ├─ ring.rs                # fixed-cap ring buffer of Bar
│     │  ├─ aggregator.rs          # tick -> N timeframes, volume delta
│     │  ├─ store.rs               # SymbolStore, the single source of truth
│     │  ├─ indicators/
│     │  │  ├─ mod.rs              # trait Indicator { fn on_bar(&mut self, ..) }
│     │  │  ├─ ema.rs rsi.rs atr.rs vwap.rs bollinger.rs volprofile.rs
│     │  ├─ levels.rs              # swing highs/lows -> support/resistance
│     │  ├─ signals.rs             # the swarm: breakout, squeeze, divergence...
│     │  ├─ narrative.rs           # Echo: signal -> English sentence
│     │  └─ state.rs               # MarketState snapshot (regime, vol pct, trend)
│     │
│     └─ api/
│        ├─ mod.rs
│        ├─ ws_human.rs            # binary frames
│        ├─ ws_agent.rs            # JSON frames
│        ├─ rest.rs                # /v1/*
│        ├─ sse.rs                 # /v1/stream, /v1/events
│        ├─ annotations.rs         # GET + POST, agent write-back
│        ├─ openapi.rs             # /openapi.json
│        └─ llms.rs                # /llms.txt   <-- agent discoverability
│
├─ web/
│  ├─ package.json
│  ├─ next.config.js               # output: 'export'
│  ├─ app/
│  │  ├─ layout.tsx
│  │  ├─ page.tsx                  # symbol grid
│  │  └─ c/[symbol]/page.tsx       # the chart
│  ├─ components/
│  │  ├─ Chart.tsx                 # mounts canvases, owns nothing else
│  │  ├─ Toolbar.tsx NarrativeBar.tsx SwarmFeed.tsx AgentConsole.tsx
│  └─ lib/
│     ├─ transport/
│     │  ├─ ws.ts                  # binary decode, zero-alloc
│     │  └─ decode.ts              # DataView readers
│     ├─ data/
│     │  ├─ series.ts              # Float64Array ring buffers
│     │  └─ viewport.ts            # time/price scales, binary search
│     └─ render/
│        ├─ engine.ts              # single rAF, dirty flags
│        ├─ layers/grid.ts candles.ts indicators.ts annotations.ts crosshair.ts
│        └─ gl/cloud.ts            # WebGL2: probability cloud / ghost paths
│
└─ agent-demo/
   └─ demo.ts                      # the agent you run live on stage
```

---

## 4. Backend internals

### 4.1 The bar

```rust
#[repr(C)]
#[derive(Clone, Copy)]
pub struct Bar {
    pub t: i64,   // ms, bar open
    pub o: f64, pub h: f64, pub l: f64, pub c: f64,
    pub v: f64,   // per-bar volume, derived from day_volume delta
}
// 48 bytes, no padding, no pointers -> memcpy straight onto the wire
```

Use `f64`, not `f32`. BTC at 100,000.12 loses cents in f32 and someone will notice.

### 4.2 Ring buffer

Fixed capacity (5000) per timeframe. Preallocated at boot. No allocation after boot anywhere on the tick path — that's the whole performance story, and it's a sentence you can say to the judges.

### 4.3 Aggregator

```rust
const TFS: [Tf; 7] = [S1, S5, M1, M5, M15, H1, D1];

fn on_tick(&mut self, t: &Tick) {
    // 1. volume delta — day_volume is CUMULATIVE
    let dv = (t.day_volume - self.last_day_volume).max(0.0);
    self.last_day_volume = t.day_volume;

    for tf in TFS {
        let slot = t.ts - (t.ts % tf.ms());
        let bar = self.ring_mut(tf).last_mut();
        if bar.t == slot {
            bar.h = bar.h.max(t.price);
            bar.l = bar.l.min(t.price);
            bar.c = t.price;
            bar.v += dv;
            emit(BarUpdate(tf, *bar));          // every tick
        } else {
            emit(BarClose(tf, *bar));           // crossing a boundary
            self.ring_mut(tf).push(Bar::open(slot, t.price, dv));
            self.indicators(tf).on_bar(bar);    // indicators step on CLOSE only
            self.signals.evaluate(tf, self);
        }
    }
}
```

Two rules that matter: indicators advance on bar **close**, never on every tick (otherwise RSI flickers and your "live" indicator value is a lie); and an empty period must still produce a flat bar, or your x-axis develops holes during quiet minutes.

### 4.4 Upstream client

- Connect `wss://ws.twelvedata.com/v1/quotes/price?apikey=...`
- Subscribe: `{"action":"subscribe","params":{"symbols":"BTC/USD,ETH/USD,SOL/USD"}}`
- Expect `{"event":"subscribe-status","status":"ok","success":[...],"fails":[...]}` — **log `fails`**, that's how you find out a symbol name is wrong instead of staring at an empty chart
- Send `{"action":"heartbeat"}` every 10s on a `tokio::time::interval`
- **Watchdog:** if no `price` event for 30s, tear down and reconnect with jittered backoff (1s, 2s, 4s, capped 30s). The docs document no stale-connection handling, so assume there is none. Silent death of this socket mid-demo is your single highest-probability failure.
- On reconnect, re-subscribe and refetch the last few bars.

Everything behind:
```rust
#[async_trait]
pub trait TickSource: Send {
    async fn run(self: Box<Self>, out: mpsc::Sender<Tick>) -> Result<()>;
}
```
`TwelveDataWs`, `Replay`, and `Synthetic` all implement it. At 12:12 the organisers may hand you a different feed; swapping it should be a one-line change in `main.rs`.

### 4.5 Fan-out

`tokio::sync::broadcast` per symbol, capacity ~1024, carrying `Arc<Frame>`. Serialise **once** per frame, not once per client. Slow clients get lagged and dropped — that's correct behaviour, don't try to buffer for them.

---

## 5. Wire protocol — the differentiator

Two encodings over the same state. This *is* the "people and agents" thesis, made literal.

### 5.1 Human: binary, `/ws`

```
header: [u8 type][u8 tf][u16 symbol_id][u32 seq]
  1 TICK      f64 ts, f64 price
  2 BAR_UPD   Bar (48B)
  3 BAR_CLOSE Bar (48B)
  4 SNAPSHOT  u32 count, then count * Bar
  5 ANNOT     json tail (rare, size doesn't matter)
  6 STATE     json tail (1/sec)
```

A snapshot of 5000 bars = **240 KB binary vs ~1.4 MB JSON**, and the browser does zero parsing — `new Float64Array(buf, offset, n)` is a view, not a copy. On the client, decode straight into preallocated ring buffers; never build an object per bar. 100k bars as JS objects is ~30 MB of heap and a GC pause mid-pan; as typed arrays it's 4.8 MB and no pauses.

Say the number out loud in the demo: *"240 kilobytes, parsed in zero milliseconds."*

### 5.2 Agent: JSON, `/agent` + REST + SSE

Same data, legible. Agents get stable field names, ISO timestamps, units, and confidence scores. Never make an agent decode a binary frame.

---

## 6. The agent API — this is what's judged

The brief says agents must read the chart *as well as a trader can*. So don't expose OHLCV and call it done — every provider already does that. Expose **what the chart means**.

```
GET  /v1/symbols
GET  /v1/chart/{sym}?interval=5min&limit=500&indicators=ema20,rsi14
       -> { meta, candles[], indicators{}, viewport{from,to,price_min,price_max} }
GET  /v1/chart/{sym}/state          <-- the important one
GET  /v1/chart/{sym}/annotations
POST /v1/chart/{sym}/annotations    <-- agents write onto the human's chart
GET  /v1/stream/{sym}               SSE, JSON frames
GET  /v1/events                     SSE, all symbols, structured signals
GET  /openapi.json
GET  /llms.txt                      plain-text map of the API, for agents
```

`/state` returns the thing a trader sees in one glance:

```json
{
  "symbol": "BTC/USD",
  "as_of": "2026-12-13T15:42:11Z",
  "price": 101432.5,
  "trend":      { "direction": "up", "strength": 0.72, "timeframe": "1h" },
  "volatility": { "atr": 412.3, "percentile": 0.88, "regime": "expanding" },
  "structure":  {
    "support":    [{ "price": 100800, "touches": 3, "strength": 0.81 }],
    "resistance": [{ "price": 102400, "touches": 5, "strength": 0.93 }]
  },
  "signals": [
    { "type": "range_breakout", "timeframe": "4h", "confidence": 0.78,
      "at": 101380, "evidence": ["volume 2.3x avg", "close above 102400 twice"] }
  ],
  "narrative": "BTC broke its four-hour range high on 2.3x average volume; volatility is expanding from the 88th percentile.",
  "visible": { "candles": 412, "from": "...", "to": "...", "indicators": ["ema20","rsi14"] }
}
```

Two details that make judges sit up:
- **`visible`** — the agent knows what the human is *currently looking at*, not just what exists. That is "the same chart", honestly delivered.
- **`evidence[]`** — every signal cites the data that produced it. No black box.

Then add **`/mcp`** (SSE transport, `rmcp` crate) exposing `get_chart`, `get_state`, `annotate`. Claude connects directly, with no glue code. It's ~45 minutes and it turns an abstract claim into something you can demonstrate from a chat window on stage.

---

## 7. Horizon — the forward half of the chart

Every chart ever built draws the past and stops at the last candle. Horizon keeps drawing. To the right of `now` there is a probability cloud, three ghost paths, and — the part nobody else will have — a score for how often the cloud was right.

### 7.1 The model

Don't reach for an LLM or a neural net. You need something that runs in under a millisecond, that you can explain in one sentence to a judge, and that is honest about uncertainty.

**Block bootstrap.** Take the last ~500 log returns at the chart's timeframe. Draw blocks of 5–10 consecutive returns at random and chain them until you have `H` steps. Repeat `M` times.

```rust
pub struct Horizon { m: usize, h: usize, paths: Vec<f64> } // M*H, preallocated

fn simulate(&mut self, rets: &[f64], last: f64, rng: &mut SmallRng) {
    for i in 0..self.m {
        let (mut p, mut s) = (last, 0);
        while s < self.h {
            let start = rng.gen_range(0..rets.len() - BLOCK);
            for k in 0..BLOCK.min(self.h - s) {
                p *= (rets[start + k]).exp();
                self.paths[i * self.h + s] = p;
                s += 1;
            }
        }
    }
}
```

M=2000, H=60 is 120k multiplications — about 0.4ms. Recompute once a second, not per frame.

Why bootstrap and not GBM: GBM assumes normal returns and constant volatility, so its cloud is a smooth symmetric cone that is visibly wrong in a crash and undersells tail risk. Bootstrapping real returns preserves fat tails and volatility clustering for free, and when a judge asks "what's your model?" the answer *"resampled blocks of this instrument's own recent returns, so the tails are the real tails"* is both short and defensible. Keep EWMA-vol GBM behind a flag as a comparison toggle — flipping between the two live is a nice 10-second beat in the demo.

### 7.2 From 2000 paths to something you can draw

Don't draw 2000 lines. Three outputs from one ensemble:

**Density grid.** Rasterise the paths into a `160 × 256` grid (time × log-price), normalise each column to its max, upload as an `R32F` texture. One upload per recompute. The fragment shader maps density → colour and alpha. 2000 paths cost exactly as much to draw as 10.

**Quantile bands.** Per step, sort the column and take p10/p25/p50/p75/p90. Five smooth polylines. These are what the human actually reads.

**Ghost paths.** Pick the three real simulated paths closest to the p10, p50 and p90 terminal values. Real draws, not averages — an averaged path is smooth in a way no real price ever is, and it looks fake.

Animate by lerping between the previous and current density texture over ~300ms in the shader. The cloud then *breathes* as data arrives instead of snapping. That is the entire "living" quality your Organism idea was chasing, for about 15 lines of GLSL.

### 7.3 Scenario conditioning — the part that's actually clever

Their idea was "what if volume drops? what if this level breaks?" The naive build re-simulates with tweaked parameters. Don't. **Filter the ensemble you already have.**

Want `P(close above 102400 in 20 bars)`? Count the paths that do it. Want the distribution *conditional* on that happening? Keep only those paths and re-normalise. It's exact conditional probability, it needs no new simulation, and it returns in microseconds:

```
POST /v1/horizon/BTC-USD/condition
{ "touches_above": 102400, "within": 20 }

-> { "probability": 0.31,
     "conditional": { "quantiles": {...}, "terminal": {...} },
     "n_paths": 612 }
```

On the chart this is a drag-a-line-and-watch-the-cloud-recompute interaction. For an agent it's a question-answering endpoint about the future. Same operation, two surfaces — exactly the thesis.

### 7.4 Calibration — ship this, it's the differentiator

Every forecast you emit, store it. When `H` bars have elapsed, score it:

- **Coverage:** did the realised price fall inside the 80% band? Track the rolling rate. A well-calibrated model sits near 0.80.
- **CRPS:** continuous ranked probability score against the realised value. Lower is better. One screenful of code.

Display it under the chart: `80% band coverage: 0.78 over 214 forecasts`. Expose it in `/v1/horizon/{sym}` as a `calibration` block.

This is the move. Anyone can draw a speculative cone. Showing a live, unflattering number for how often your own cone was right is a thing a serious quant platform does and a hackathon project never does. And **replay generates the history for it in seconds** — run 5000 bars of BTC through at 500x before the demo and you walk in with 200+ scored forecasts instead of an empty counter.

### 7.5 API

```
GET  /v1/horizon/{sym}?interval=5min&steps=60
POST /v1/horizon/{sym}/condition
```

```json
{
  "symbol": "BTC/USD", "generated_at": "...", "interval": "5min", "steps": 60,
  "model": { "kind": "block_bootstrap", "block": 8, "paths": 2000, "lookback": 500 },
  "quantiles": { "p10": [...], "p25": [...], "p50": [...], "p75": [...], "p90": [...] },
  "terminal":  { "mean": 101980.2, "sd": 1340.7, "p05": 99_820, "p95": 104_210 },
  "branches": [
    { "id": "b1", "label": "continuation", "probability": 0.41,
      "path": [...], "drivers": ["trend strength 0.72", "vol expanding"] }
  ],
  "calibration": { "coverage_80": 0.78, "crps": 412.6, "n": 214 }
}
```

`drivers[]` matters for the same reason `evidence[]` does on signals: the agent gets *why*, not just *what*.

### 7.6 Cost control

Recompute on bar close, plus at most 1Hz on ticks. Only for the symbol in the viewport, only for the active timeframe. Hold the ensemble in a preallocated `Vec<f64>` reused every pass — no allocation on the forecast path either.

---

## 8. Frontend — how to actually hit 60fps

**Hard rule: React never sees a tick.** React renders chrome (toolbar, panels, feed) and mounts canvases. The data path is `WebSocket → typed array → rAF → canvas`, entirely outside React. Not one `setState` per tick. Ignore this and you will be at 12fps by 14:00 and you will not know why.

**Three stacked canvases:**
1. `bg` — grid, axes. Redraw only on resize/zoom.
2. `main` — candles, indicators, annotations. Redraw on viewport change or bar close.
3. `fx` — live candle, crosshair. Redraw every frame.
4. `gl` — WebGL2 Horizon cloud, behind `fx`. Redraw on recompute and on viewport change, plus during the 300ms lerp.

Per tick you repaint only layer 3, which is a handful of shapes.

**Visible-slice rendering.** Binary-search the time index for the viewport, draw only those bars. Panning across 100k bars costs the same as panning across 500.

**One path per colour.** Don't call `fillRect` 400 times. Accumulate all green bodies into one `Path2D`, all red into another, two fills total. Same for wicks with a single stroked path. This alone is usually 5–10x.

**The rest:** handle `devicePixelRatio` properly or everything is blurry; snap coordinates to half-pixels for crisp 1px lines; `requestAnimationFrame` once globally with dirty flags, never per-layer; `{ alpha: false }` on the background context; wheel-zoom anchored at the cursor; and compute indicators client-side too, so changing an EMA period is instant instead of a round trip.

---

## 9. Deployment

**One Fly.io machine**, `shared-cpu-2x`, 1GB.

Region: **`bom`** (Mumbai) — Fly has no Gulf region, and Mumbai is ~25–35ms from DIFC against ~110ms from Frankfurt. You are demoing in the room on venue wifi, so that difference is felt on every crosshair drag.

**Build environment on this laptop.** Windows Application Control blocks cargo
from executing build scripts — `proc-macro2`, `httparse` and friends all fail
with os error 4551 — so there is no native Rust build here, in any directory.
Docker Desktop's Linux engine would not start either. The working path is
**WSL Ubuntu**, which already has cargo 1.97 and 22 cores: `./run.sh` inside
WSL builds and runs everything, with `CARGO_TARGET_DIR` on the Linux
filesystem so incremental builds take ~3s instead of crawling over 9p.
Fly builds remotely, so none of this affects deployment.

**Serve the frontend from the Rust binary.** `next build` with `output: 'export'`, copy `out/` into the image, serve with `tower_http::services::ServeDir`. One deploy, one origin — no CORS, no preflight on the WS upgrade, no Vercel-to-Fly hop, nothing to misconfigure at 19:00.

```dockerfile
FROM rust:1-alpine AS srv
RUN apk add --no-cache musl-dev
WORKDIR /b
COPY server/ .
RUN cargo build --release

FROM node:22-alpine AS web
WORKDIR /w
COPY web/package*.json ./
RUN npm ci
COPY web/ .
RUN npm run build          # output: 'export' -> /w/out

FROM alpine
COPY --from=srv /b/target/release/horizon /horizon
COPY --from=web /w/out /static
ENV STATIC_DIR=/static
EXPOSE 8080
CMD ["/horizon"]
```

```toml
# fly.toml
app = "horizon"
primary_region = "sin"

[http_service]
  internal_port = 8080
  force_https = true
  auto_stop_machines = false      # NEVER. In-memory state + upstream socket.
  min_machines_running = 1
  max_machines_running = 1        # 3-connection cap. One instance only.

[[vm]]
  size = "shared-cpu-2x"
  memory = "1gb"
```

`fly secrets set TD_API_KEY=...`

**Deploy in the first hour, with a hello-world.** Then redeploy at the end of every phase. The failure mode that loses hackathons is a first deploy attempted at 18:50.

Keep `cloudflared tunnel --url http://localhost:8080` ready as a last-resort backup, but the rules say production, so production is the plan.

---

## 10. The seven phases

All times **your local (UTC+8)**. Dubai is −4h. Every phase ends with a deploy to production and a commit — no exceptions, because a phase that isn't deployed didn't happen.

---

### Phase 1 — Foundation  ✅ DONE
**Sat 08:30 → 09:10**

Toolchain and a live URL. Nothing clever.

- `rustup` + `flyctl`, both missing right now. Start the install before you read anything else.
- `cargo new server`, add tokio/axum/serde/tracing, build once so the dep tree is cached (~5 min you only pay once).
- `npx create-next-app web`, set `output: 'export'`, strip the boilerplate to a black page.
- Dockerfile from §9, `fly launch --no-deploy`, region `sin`, then `fly deploy`.
- Axum serving `ServeDir` on `/` and `{"ok":true}` on `/health`.

**Done when:** your phone, on mobile data, loads `https://horizon.fly.dev` and sees your black page.
**Trap:** the alpine/musl Rust build is slower than you expect. Kick off the first `fly deploy` and write the Next scaffold while it runs.

---

### Phase 2 — Data spine  ✅ DONE
**Sat 09:10 → 11:30**

The part everything else sits on. No UI yet.

- `model/bar.rs`, `model/tick.rs`, `engine/ring.rs` — preallocated, `#[repr(C)]`.
- `feed/source.rs` — the `TickSource` trait. **Three implementations from the start:** `TwelveDataWs`, `Replay`, `Synthetic`. The synthetic one is a random walk and it is what lets you keep working when the feed misbehaves at 02:00.
- `feed/twelvedata_ws.rs` — connect, subscribe, heartbeat every 10s, 30s watchdog, jittered reconnect. Log `subscribe-status.fails`.
- `feed/rest.rs` — `POST /batch` backfill, 5000 bars × 4 symbols, one round trip. Parse the string prices. Reverse the `desc` order. **Write the response to `fixtures/` on disk** and load from there in dev.
- `engine/aggregator.rs` — 7 timeframes, `day_volume` delta, flat bars for empty periods.
- `GET /v1/chart/{sym}` returning real JSON candles.

**Done when:** `curl https://horizon.fly.dev/v1/chart/BTC-USD?interval=1min` returns candles that match a real BTC chart, and the 1-minute bar visibly advances when you re-curl 60s later.
**Trap:** symbol strings. `BTC/USD` in the URL path needs encoding — standardise on `BTC-USD` externally and map internally.

---

### Phase 3 — The renderer  ✅ DONE
**Sat 11:30 → 12:50**

The longest phase and the one that decides whether you look fast.

- Binary protocol from §5. Server side: `bytes::BufMut`, one `Arc<Bytes>` per frame, broadcast fan-out.
- Client: `lib/transport/ws.ts` decoding via `DataView` into preallocated `Float64Array` rings. **No objects per bar, ever.**
- `lib/render/engine.ts` — one global rAF, dirty flags, four canvases, `devicePixelRatio`.
- `layers/candles.ts` — visible-slice binary search, two `Path2D` fills, one stroked wick path.
- `layers/grid.ts` — time and price axes, nice-number tick selection.
- Interaction: wheel-zoom anchored at cursor, drag-pan with momentum, crosshair + OHLC readout.

**Done when:** 100,000 bars loaded, you can flick-scroll through all of them without a dropped frame, and the live candle updates in place. Check with the Performance tab, not vibes — you want frames under 16ms with GC pauses absent, not rare.
**Trap:** the moment you pipe tick data through React state, you lose. Canvas refs and imperative draws only.

**Then sleep.** 22:00 → 08:00. Non-negotiable. Phases 5 and 7 need judgement, and judgement is the first thing to go. People lose hackathons at 03:00 by building something they delete at 10:00.

---

### Phase 4 — Indicators and the agent API ✅ DONE
**Sat 20:10 → 22:40**

Built, tested, running. 26 Rust unit tests pass.

- `engine/indicators.rs` — EMA, SMA, RSI (Wilder), ATR (Wilder), Bollinger,
  VWAP, MACD. Parsed from `ema20,rsi14,bb20_2,macd12_26_9,vwap`.
- `engine/levels.rs` — fractal swing pivots, clustered with an ATR-scaled
  tolerance, scored on touches, recency and directional purity.
- `engine/state.rs` — trend direction and strength, volatility with its
  percentile and whether it is expanding, RSI, regime, change over
  1h/4h/24h/7d, the window's range, nearest support and resistance, and a
  one-sentence `narrative` assembled from exactly those fields.
- `engine/annotations.rs` — the write path. Bounded ring per symbol,
  validated shapes, fanned out to every browser.
- `api/sse.rs` — `/v1/stream/{sym}` and `/v1/events`.
- `api/mcp.rs` — `/mcp`, JSON-RPC over Streamable HTTP. Five tools:
  `list_symbols`, `get_state`, `get_chart`, `get_levels`, `annotate`.
- `/openapi.json` and `/llms.txt`.
- `web/lib/indicators.ts` — the browser mirror, into reused typed arrays.
- Chart: indicator toolbar, stacked oscillator panes, Bollinger fill, agent
  marks with hover text, and a market-state rail that renders the same object
  the API serves.

**Done when:** met. An MCP client calling `get_state` on BTC gets the trend,
the volatility percentile, the levels with touch counts, and a quotable
sentence; calling `annotate` puts a mark on the running chart within a frame.

**Three decisions that departed from the plan above, and why:**

1. *Indicators are batch, not incremental.* The longest slice we ever serve
   is 5,000 bars and every indicator is one linear pass, so a full recompute
   is tens of microseconds — far below the JSON serialisation around it.
   Incremental state would have bought nothing and added a second place for a
   warmup bug to hide.
2. *MCP is hand-rolled, not `rmcp`.* The server never initiates a message, so
   the entire transport it needs is JSON-RPC in, JSON-RPC out: about sixty
   lines. The protocol is stable; the crates are still churning their API.
3. *Annotations were added, and are not in the plan above.* They are the
   cheapest way to make the agent story visible rather than described: an
   agent's conclusion lands on the human's screen, with its name on it. This
   is the Agent Swarm Annotations idea, reduced to what one evening buys.

**The bug worth remembering.** Diffing the Rust and TypeScript implementations
against each other at the same bar showed nine series agreeing to float noise
and VWAP out by 1.8%. VWAP is cumulative from the start of the UTC day; the
API was computing it over a 300-bar warmup slice, so it anchored to the start
of that slice instead and quietly returned a different quantity from the one
on the chart. Fixed with a per-indicator `warmup(tf)` — VWAP asks for a whole
day — and a regression test. Two implementations is normally a smell; here it
is the thing that caught it, because the promise of this product is that the
agent and the human read the same numbers.

---

### Phase 5 — Horizon ✅ DONE

**Sat 18:00 → 22:00 (4h), then sleep**

Section 7, built in this order so each step is independently shippable:

1. Block bootstrap + quantile bands → render as five polylines. *Ship it.* (60 min)
2. Density grid → `R32F` texture → WebGL2 shader with colormap. *Ship it.* (60 min)
3. Calibration store + coverage/CRPS + the on-screen number. *Ship it.* (40 min)
4. `/v1/horizon` + `/condition` endpoint. (30 min)
5. Ghost paths and the 300ms texture lerp, if time remains. (20 min)

**Done when:** the cloud is on the chart, it breathes, and there is a coverage number under it that isn't 0.00.
**Trap:** step 2 is where you can lose two hours to WebGL boilerplate. If the shader isn't drawing by 14:30, drop it — the quantile bands alone look good, and a filled band between p10 and p90 with 20% alpha is 90% of the visual for 5% of the risk.

#### What shipped

All five steps, plus conditioning on the chart. 45 unit tests pass.

| File | What it is |
| --- | --- |
| `engine/horizon.rs` | Three models, quantiles, density grid, ghost paths, path filtering |
| `engine/calibration.rs` | Pending forecasts, settlement on bar close, coverage + CRPS |
| `engine/horizon_store.rs` | Per-symbol ensemble cache, `[tf][model]` calibration buckets, history backfill |
| `api/horizon.rs` | `/v1/horizon/{sym}`, `/condition`, `/calibration`; narration for MCP |
| `web/lib/horizon.ts` | Fetch, base64 grid decode, blur, colour LUT, 300ms crossfade |
| `web/lib/render/layers.ts` | `drawHorizon` — cloud, bands, ghosts, median, the *now* divider |
| `web/components/HorizonPanel.tsx` | The readout and the calibration bar |

#### Five departures from the plan

**1. No WebGL. The cloud is a 60×160 canvas scaled up by `drawImage`.**
The plan's own trap note said to drop the shader if it wasn't drawing in
time. It never got started: the grid is about 10,000 cells, and blitting a
tiny offscreen canvas into the forward region with the browser's bilinear
filtering *is* a texture upload and a colormap, in four lines, with no
context to lose and no second render path to maintain. Budgeted 60 minutes,
cost about ten. The 300ms crossfade between successive grids — what makes
the cloud breathe — is fifteen more lines on top.

**2. The default model is filtered historical simulation, not the block
bootstrap.** GARCH(1,1)-shaped recursion (α=0.08, β=0.90), standardising
each historical return by the volatility that prevailed when it happened and
re-inflating by the volatility forecast for the step being simulated. Raw
block bootstrap is still there and still selectable; so is a normal-returns
GBM. All three are scored side by side, which is the point.

**3. Conditioning is ensemble filtering, not re-simulation.** Asking "what
if it reaches 102,624?" keeps the paths that do and recomputes quantiles and
density over that subset. Exact, not approximate, and it costs a scan rather
than a second simulation — the whole conditional response is one pass over
paths already in memory.

**4. The density grid goes over the wire as base64 bytes, not JSON numbers.**
Each cell is normalised to [0,1] and feeds a 256-step colour ramp, so one
byte is exactly as much precision as anything downstream can use. 148KB a
poll became 20KB.

**5. The rail is tabbed.** Horizon and Market State are each a full panel;
stacked, they were 1,323px of content in a 525px rail, which buried Market
State 800px below the fold.

#### Three bugs worth recording

**The variance runaway.** Asking for `touches_above: 99999` on XRP at $2.41
came back with *two matching paths* and a median of 3.9e30. The GARCH
recursion is `v' = ω + (α·z² + β)·v`, so any residual with `z² > (1−β)/α`
grows the variance, and across 4,000 paths × 60 steps a block that chains
several large residuals compounds without bound. Fixed by capping
conditional variance at 25× the long-run level (5× in standard deviation) —
standard practice in filtered historical simulation, and it says something
defensible rather than arbitrary: volatility can spike, but not beyond five
times its own long-run level inside one horizon. There is now a test that
simulates 4,000 paths at three volatility levels and asserts no path moves
more than 20× in either direction.

**Calibration coverage stuck at 0.60 against a nominal 0.80.** Two
independent causes, both found by measuring realised versus simulated
dispersion rather than by reading the code. First, the original EWMA (λ=0.94)
is IGARCH: `E[v'] = v`, so variance is a martingale and a forecast begun in
a quiet stretch stays quiet for all 60 steps. Replacing it with a
mean-reverting GARCH shape (persistence 0.98, half-life ≈34 bars) was most of
the fix. Second, the backfill anchors were 4 bars apart, so 136 "independent"
scored forecasts were heavily-overlapping windows over about nine hours of
one stretch of history; the stride is now at least the horizon length.
Coverage went 0.588 → 0.727 on BTC 1min.

**A test that was wrong about its own fixture.** `conditioning_is_a_subset`
failed with "expected a strict subset, got 0". The model was fine; the test's
random walk divided by `2^31` on a value it had already shifted to 31 bits,
so every step was negative and the series only ever fell — no path could rise
1%. Worth recording because the first instinct was to go looking in the
simulation.

#### Where it landed

Scored on 121 non-overlapping 60-bar forecasts per symbol per timeframe,
seeded from history at boot (all three models, 1min and 15min, ~1.5s on a
background thread):

| Symbol / tf | Model | Coverage (nominal 0.80) | CRPS % of price |
| --- | --- | --- | --- |
| BTC 1min | filtered | 0.694 | 0.994 |
| BTC 1min | block | 0.760 | 0.993 |
| BTC 1min | gbm | 0.702 | 0.936 |
| ETH 15min | filtered | 0.826 | 3.890 |
| ETH 15min | block | 0.793 | 3.937 |
| ETH 15min | gbm | 0.826 | 3.669 |

The honest reading: **on the synthetic feed the filtered model is not better
than the others**, and on BTC 1min the plain normal model has the best CRPS.
That is the expected result and not a bug — the synthetic walk has near-iid
returns with no volatility clustering, so there is nothing for volatility
filtering to exploit, and a model that assumes clustering pays for the
assumption. The comparison is worth keeping visible precisely because it can
come out this way; it is also the reason to re-read this table against the
live Twelve Data crypto feed, where clustering is real, before claiming
anything for FHS on stage.

Panel copy says the same thing in words — "below the 80% it claims: treat the
band as overconfident" — rather than hiding a 0.69 behind a green tick.

#### Agent surface

`get_forecast` takes `symbol`, `interval`, `steps`, `model`, and any of
`touches_above`, `touches_below`, `stays_above`, `stays_below`, `ends_above`,
`ends_below`, `within`. It answers in prose, with the calibration verdict
attached to every answer:

> 69% of 4000 simulated paths for BTC/USD touch 102,624 or above (2,757
> paths). Conditional on that: over the next 1.0 hours… Calibration on this
> symbol and interval: the 80% band has contained the realised price 73% of
> the time over 121 scored forecasts… That is below the 80% it claims.

A scenario too rare to resolve gets a probability and an explicit refusal to
describe a distribution, rather than quantiles computed from two paths.

### Phase 6a — Ask, and the view-command bus ✅ DONE

Built Saturday night, ahead of the window, because the plan changed: the
product now has a chat agent that drives the chart, by voice or text.

**The bus.** A view command — symbol, interval, indicators, window,
forecast, each field optional — broadcasts over the same channel as bar
closes. The chat panel, Claude Desktop over MCP, and `curl` all send them
and the browser cannot tell which. Verified all three end to end.

**One tool registry.** `mcp::tools()` and `mcp::call()` are the definitions
and the dispatcher; `api/chat.rs` translates them into OpenAI
function-calling shape and adds nothing of its own. A tool cannot work in
the chat panel and not over MCP, because there is only one of it. That is
the "same surface for humans and agents" claim made structurally instead of
asserted on a slide.

**The model is the fallback.** `engine/intent.rs` matches every line first;
a confident match answers in **44µs** with no network call. Only what it
cannot account for reaches the language model. Written that way on purpose:
a demo that depends on conference wifi is a demo that can fail in front of
judges, and the panel shows which path answered rather than hiding it.

Keyword matching is right for this input, not a shortcut. The register is
speech transcribed from a noisy room in whatever English the speaker has —
"brother can you put rsi on the 5 minute" — where word order carries almost
no information, so the parser does not use any.

**The confidence bug.** The first version divided matches by total words,
so "show me the 5 minute chart with RSI" scored 0.50 and went to the model:
*show, me, the, chart, with* were counted against a perfectly clear
instruction. The denominator is now matched concepts plus unrecognised
*content* words, with a filler list. Terse commands score 1.0; a long
question with one keyword buried in it scores under 0.3.

**Voice.** In through the browser's own recogniser, out through
`speechSynthesis`. Free, no key, no round trip, and it stops speaking the
moment the mic opens. Chrome and Edge only; the buttons do not render
elsewhere.

### Phase 6b — Measured, not claimed ✅ DONE

`engine/metrics.rs`: a cut-down HDR histogram — exact below 16µs, four
buckets per octave above it, one relaxed atomic add per observation.
Precision matters because some of what is measured is 40µs, and an
instrument that takes a lock or reads the clock twice would be measuring
itself. The ~12% error bound is a test, not a comment.

`/v1/metrics` serves it; the **Perf** tab reads it at 1Hz. `/v1/metrics/reset`
exists because cumulative-since-boot is the wrong window for a demo, and
being able to zero the counters and run a load test in front of someone is
the difference between a measurement and an anecdote.

**What it caught on the first run.** Tick→wire p50 was 72µs and p99 was
**491,520µs**. Not noise: `backfill` took the horizon slot mutex once and
held it across 120 simulations of 4,000 paths, while the ingest loop wanted
that same mutex on every bar close. Every closing bar for the first forty
seconds of the process queued behind calibration seeding. Simulating
outside the lock and taking it only to record the result:

| | before | after |
| --- | --- | --- |
| tick→wire p99 (boot window) | 491,520µs | 288µs |
| tick→wire max | 653,214µs | 885µs |

A 1,700× improvement on p99, found in the first five minutes of having the
numbers, in code that had passed every test and looked correct.

### Phase 6 — Official window: adapt, Echo, Swarm
**Sun 12:12 → 16:30 — the clock they're actually counting**

**12:12–12:40: read the brief and the feed spec properly.** Do not skip this. If they've released a different feed, a required symbol set, or a specific deliverable, that reshapes everything — and because you built behind `TickSource`, adapting is an afternoon, not a rebuild. Write down explicitly what the task asks for that you don't yet have.

Then:
- `engine/signals.rs` — breakout, volatility squeeze, RSI divergence, volume spike, level reclaim. Each emits type, timeframe, confidence, `evidence[]`.
- `engine/narrative.rs` — templated sentences from signals + state. Templates, not an LLM: deterministic, instant, free, and it never says something stupid on stage.
- `layers/annotations.ts` — marks fading in and out on the canvas.
- `api/annotations.rs` — `GET` + `POST`, broadcast straight to the human WS.
- `agent-demo/demo.ts` — the agent you actually run live.

**Done when:** `curl -X POST .../annotations` and the mark appears on your chart in under 100ms.
**Trap:** signals that fire constantly are noise and read as broken. Rate-limit to one per type per timeframe per 10 bars.

---

### Phase 7 — Harden, polish, rehearse
**Sun 16:30 → 19:12**

- **16:30–17:15 — failure modes.** Kill the upstream socket and watch it recover. Load with the server down. Load a symbol that doesn't exist. Open two browsers. Empty states, loading states, reconnect banner.
- **17:15–17:45 — seed the calibration history.** Run replay at 500x across every symbol so the coverage counter shows 200+ scored forecasts, not 3.
- **17:45–18:20 — visual polish.** One dark theme, one accent colour, one font. Consistent spacing. Favicon. Title tag. This is cheap and judges read it as competence.
- **18:20–18:40 — final deploy.** Then stop writing code. Seriously.
- **18:40–19:12 — rehearse the demo three times, out loud, on the production URL.** Time it. Cut whatever doesn't fit in five minutes.

**Trap:** the urge to add one more thing at 18:50. The answer is no.

---

### If you fall behind

Phases 1–3 are load-bearing; everything else is optional. Drop in this order: ghost paths → the WebGL cloud (keep bands) → MCP (keep REST) → narrative (keep signals) → conditioning. A fast, beautiful chart with a clean agent API beats a stuttering one with every feature.

---

## 10. The demo (5 min, rehearse it)

1. Open production. BTC streaming, candles moving. Drag the crosshair, flick-scroll back 100,000 bars. *"No library. My renderer. 240KB binary snapshot, zero parse."*
2. Point at the narrative bar as it updates itself.
3. Switch to a closed market, hit **Replay at 200x** — months of history in seconds, swarm annotations firing as they would have fired live.
4. Alt-tab to Claude, connected over MCP. Ask: *"What's happening on BTC right now?"* It answers from `/state`, citing evidence.
5. Ask it: *"Mark the level you'd watch."* It POSTs an annotation. **Tab back — the mark is on the chart.**
6. *"Same chart. One for the eye, one for the API. Neither is a second-class view of the other."*

Stop there.

---

## 11. Pre-flight checklist

- [ ] `rustup` installed, `cargo build` of a tokio+axum skeleton already cached
- [ ] `flyctl` installed, authed, app created, hello-world deployed
- [ ] Twelve Data key in hand; confirm plan tier (Basic/Grow = 8 trial symbols only)
- [ ] WS tested end to end **before Sunday** — on Saturday, crypto still ticks
- [ ] Exact crypto symbol strings confirmed against `subscribe-status.success`
- [ ] Historical bars for 4–6 symbols cached to disk as a local fixture, so you can build with the feed down
- [ ] Phone hotspot ready; venue wifi will be shared by 20 people pulling Docker images
