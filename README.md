# Aether

Real-time market charts for people and agents. Twelve Data hackathon, Dec 2026.

One Rust process ingests ticks, aggregates them into seven timeframes, and
serves the same state twice: as a compact binary stream for the browser, and as
JSON for agents.

## Run

```
docker compose up --build
# http://localhost:8080
```

With no `TD_API_KEY` the server runs the synthetic feed and generates 120,000
bars of 1-minute history at boot, so the whole UI works offline.

With a key, it backfills 5,000 real bars per symbol through `POST /batch` and
streams live ticks from `wss://ws.twelvedata.com/v1/quotes/price`.

## Why it is built this way

- **The feed is ticks, not candles.** There is no OHLCV stream upstream, so
  multi-timeframe aggregation is the backend's job. One tick updates seven
  rings and fans out, allocating nothing.
- **Three upstream connections per API key, total.** One process holds one
  socket. No autoscaling, no serverless, one machine.
- **`day_volume` is cumulative.** Per-bar volume is the delta.
- **Binary to the browser, JSON to agents.** A 5,000-bar snapshot is 240KB
  binary against ~1.4MB of JSON, and the browser does no parsing.

**Horizon** is the forward half of the chart: 4,000 simulated paths from the
last close, drawn as a probability cloud with quantile bands and three real
sampled paths through it. Three models — filtered historical simulation,
raw block bootstrap, normal-returns GBM — and under each one a live score
for how often its 80% band has actually contained the price, computed from
non-overlapping forecasts settled against what happened next. The score is
reported whether or not it flatters the model. Clicking a support or
resistance level conditions the whole cloud on reaching it, by keeping the
paths that do.

**Ask** is a chat panel that drives the chart. "Show me the 5 minute with
RSI", "the last two hours", "what if it hits 103000" — typed or spoken. It
runs on the same tool registry as the MCP server, so the panel in the page
and Claude Desktop are two clients of one surface. Every line goes to a
deterministic parser first and only reaches the language model if that
parser could not account for it, which means the common instructions are
answered in **0ms with no network call** and the demo survives losing the
wifi.

Because view commands go out over the same broadcast channel as bar closes,
anything can drive the chart:

```
curl -X POST localhost:8080/v1/view/BTC-USD -H 'content-type: application/json' \
  -d '{"interval":"15min","indicators":["ema20","bb20_2"],"last_ms":86400000}'
```

and the browser follows, live.

### Checkable, not just calibrated

Every forecast on this chart asks to be believed. One of them can be looked at.

```
curl 'localhost:8080/v1/horizon/BTC-USD/hindcast?interval=1min&back=60&steps=60'
```

That stands sixty bars in the past, builds an ensemble from **only** the bars
at or before that point, and returns the cone together with what the market
actually did inside it:

```json
"hindcast": {
  "back": 60, "scored": 60, "complete": true,
  "inside_80_band": 49, "coverage": 0.817,
  "landed_at_percentile": 41
}
```

On the chart it draws behind the candles, so the bars it is being judged
against are visible inside the band.

Across 40 anchors on BTC 1-minute, mean pointwise coverage was **0.798**
against a nominal 0.80 — but the *terminal* close landed inside the 10-90
band only **72.5%** of the time. The band is well calibrated along its length
and overconfident at the far end, which is what the headline calibration
figure of 0.71 has been reporting all along, since that figure scores the
terminal step only.

A hindcast is deliberately not recorded. It uses a fresh ensemble, never
touches the cached slot, and is never fed to the calibration record — a
forecast whose outcome is already known has no business grading the model.

## Measured, not claimed

Every path worth timing records into a histogram in the process, and the
**Perf** tab reads it live. Steady state on one laptop core, release build,
4 symbols and 7 timeframes:

| | p50 | p99 |
| --- | --- | --- |
| Feed tick → frame on the wire | 72µs | 176µs |
| Aggregating one tick into 7 timeframes | 2µs | 11µs |
| Chat turn (keyword path) | 44µs | 72µs |
| Market state: indicators, levels, narrative | 72µs | 1.7ms |
| Forecast: 4,000 paths, bands, density grid | 7.7ms | 18ms |
| Frame render, 100,000 bars loaded | 1.4ms | — |

The instrumentation earned itself back immediately: it showed tick→wire p99
at **491ms** for the first forty seconds of every process. `backfill` held
the horizon slot mutex across 120 simulations while the ingest loop wanted
the same mutex on every bar close. Taking the lock per anchor instead of
around the loop took that p99 to **288µs**.

## Endpoints

| | |
|---|---|
| `GET /health` | liveness |
| `GET /v1/symbols` | symbols, last price, bars loaded per interval |
| `GET /v1/chart/{slug}?interval=1min&limit=500&indicators=ema20,rsi14` | candles plus indicator series |
| `GET /v1/chart/{slug}/state?interval=1h&lookback=500` | trend, volatility, momentum, regime, levels, narrative |
| `GET /v1/chart/{slug}/levels` | support and resistance with touch counts |
| `GET /v1/stream/{slug}?interval=1min&closes_only=true` | SSE: `hello`, `bar`, `close`, `annotation` |
| `GET /v1/events` | SSE across every symbol: `close`, `annotation` |
| `GET /v1/horizon/{slug}?interval=1min&steps=60&model=filtered_bootstrap` | the forward distribution: quantile bands, density grid, ghost paths, calibration |
| `POST /v1/horizon/{slug}/condition` | the same, conditional on a scenario — `touches_above`, `stays_below`, `ends_above`, `within`, … |
| `GET /v1/horizon/{slug}/calibration?interval=1min` | how often this model's 80% band has actually contained the price, per model |
| `POST /v1/chat` | ask in English; replies, and returns the view changes it made |
| `POST /v1/view/{slug}` | drive the chart directly — symbol, interval, indicators, window, forecast |
| `POST /v1/annotations` | draw on the chart the human is watching |
| `GET`/`DELETE /v1/annotations/{slug}` | list, or clear |
| `DELETE /v1/annotations/{slug}/{id}` | retract one |
| `GET /v1/metrics` | latency percentiles and throughput, measured in the running process |
| `POST /v1/metrics/reset` | zero the counters and measure from now |
| `POST /mcp` | MCP over Streamable HTTP |
| `GET /openapi.json`, `GET /llms.txt` | how an agent finds its way in |
| `WS /ws` | binary stream; send `{"action":"subscribe","symbol":"BTC-USD","tf":"1min"}` |

Slugs use `-` where symbols use `/`: `BTC/USD` is `BTC-USD`.

Indicator names, shared by the API, the MCP tools and the chart's own
toolbar: `ema<n>`, `sma<n>`, `rsi<n>`, `atr<n>`, `bb<n>_<k>`,
`macd<f>_<s>_<g>`, `vwap`. Warmup values are `null`, and the arrays line up
index-for-index with `candles`.

## Agents

```
claude mcp add --transport http aether http://localhost:8080/mcp
```

Seven tools: `list_symbols`, `get_state`, `get_chart`, `get_levels`, `get_forecast`, `set_view`,
`annotate`. `get_state` answers "what is BTC doing?" in one call and returns
a `narrative` field the model can quote. `annotate` draws on the chart the
human is looking at — the mark appears within a frame, over SSE, with the
agent's name on it.

The server implements MCP by hand rather than through `rmcp`: it never
initiates a message, so the entire transport it needs is JSON-RPC in, JSON-RPC
out, which is about sixty lines and brings no version churn with it.

Indicators are computed twice — once in Rust for the API, once in TypeScript
for the chart. That is deliberate: the browser can change an EMA period with
no round trip, and an agent still reads exactly the numbers that are drawn.
Both implementations are tested against the same definitions.

## Wire format

Header is 8 bytes little-endian: `[u8 type][u8 tf][u16 sym][u32 seq]`.

| type | payload |
|---|---|
| 1 `TICK` | `i64 ts`, `f64 price` |
| 2 `BAR_UPD` | `Bar` (48B) |
| 3 `BAR_CLOSE` | `Bar` (48B) |
| 4 `SNAPSHOT` | `u32 count`, then `count` x `Bar` |

`Bar` is `i64 t`, then `f64 o,h,l,c,v` — exactly 48 bytes, no padding.

## Layout

```
server/src/model      Bar, Tick, Tf
server/src/engine     ring buffer, aggregator, hub, indicators, levels,
                      market state, agent annotations
server/src/feed       source enum, twelvedata ws, rest backfill, synthetic
server/src/api        binary protocol, rest, sse, mcp, browser websocket
web/lib               typed-array series, binary decoder, transport,
                      indicator mirror, agent SSE channel
web/lib/render        rAF engine + canvas layers
```

See ARCHITECTURE.md for the full plan.

## Deploy

flyctl v0.5.29 is installed but winget has not put it on PATH yet. Either open
a new terminal, or call it directly:

```
$fly = "$env:LOCALAPPDATA\Microsoft\WinGet\Packages\Fly-io.flyctl_Microsoft.Winget.Source_8wekyb3d8bbwe\flyctl.exe"
& $fly auth login
& $fly launch --no-deploy --name aether --region bom
& $fly secrets set TD_API_KEY=...
& $fly deploy
```

Fly builds the Dockerfile remotely, so the local Docker failure does not matter.
`fly.toml` pins one machine in `bom`: in-memory state plus a single upstream
socket means autoscaling would break both.

## Note on this machine

Windows Application Control blocks cargo from executing build scripts — every
proc-macro crate fails with os error 4551, in any directory — and Docker
Desktop's Linux engine would not start. The dev loop is therefore WSL:

```
wsl -d Ubuntu
cd /mnt/c/Users/manav/Desktop/randopm/charts
./run.sh
```

`run.sh` builds the server with `CARGO_TARGET_DIR=$HOME/aether-target` (on the
Linux filesystem, which makes incremental builds ~3s instead of ~40s), builds
the static web export, and runs the binary.

One trap worth remembering: `cargo test` builds the *test* binary, not
`debug/aether`. After a fix, run `cargo build` and check the binary's mtime
before restarting, or you will debug a change that is not in the running
process.
