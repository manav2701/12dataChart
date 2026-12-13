# What Horizon can do

Counted, not estimated: every number below was read out of the running
build, either from the engine's own catalogue or from the chart's API at
runtime. Where a reference project has something we do not, it says so.

## The headline

| | count | where it came from |
|---|---|---|
| Chart types | **25** | TradeCanvas `ChartType` union |
| Indicators | **143** | `chart.getAvailableIndicators()` on the live page |
| Drawing tools | **76** | `BuiltInDrawingToolType` union |
| Horizon's own analysis | **9** | the Rust engine |
| **Total** | **253** | |

Horizon wrote the engine, the forecast and the agent surface. The drawing
surface is TradeCanvas (MIT), fed entirely by Horizon's own bars. That was a
deliberate trade: seventy-six drawing tools hand-rolled in a hackathon would
have been worse versions of tools that already exist, and would have cost
the forecast work that nothing else has.

---

## 1. Chart types (25)

Candlestick · hollow candle · Heikin-Ashi · smoothed Heikin-Ashi · bar ·
HLC bars · hi-lo · line · step line · spline · line with markers · dots ·
area · step area · HLC area · baseline · columns · equivolume ·
volume candles · **Renko** · **line break** · **Kagi** ·
**point & figure** · **range bars** · **footprint**

The last six build their own bars from price rather than from time, so they
need no clock — which is why they survive a feed whose timestamps are
minute-aligned.

## 2. Drawing tools (76)

**Lines and channels (13)** — trend line, ray, extended line, horizontal
line, horizontal ray, vertical line, cross line, info line, trend angle,
parallel channel, disjoint channel, regression channel, flat top/bottom

**Fibonacci (10)** — retracement, extension, channel, time zones, arcs,
circles, spiral, speed resistance fan, wedge, pitchfan

**Gann and pitchforks (6)** — Gann box, Gann fan, Gann square, pitchfork,
Schiff pitchfork, modified Schiff pitchfork

**Elliott (6)** — impulse, correction, triangle, double combo, triple
combo, generic wave

**Patterns (8)** — XABCD, ABCD, cypher, head and shoulders, three drives,
bars pattern, triangle, flag

**Shapes (8)** — rectangle, rotated rectangle, ellipse, circle, arc, curve,
polyline, path

**Measurement (7)** — measure, price range, date range, date and price
range, risk/reward, projection, forecast

**Volume and structure (3)** — anchored VWAP, volume profile range, cyclic
lines / time cycles

**Annotation (15)** — text, anchored text, note, anchored note, callout,
balloon, signpost, flag, price label, arrow, arrow mark, icon, brush,
highlighter, sine line

## 3. Indicators (143)

Every id below is live; the assistant can add any of them by name.

**Moving averages and overlays (32)** — sma, ema, wma, hma, vwma, dema,
tema, smma, alma, kama, lsma, mcginley, hamming, madouble, matriple,
machannel, macross, maribbon, gmma, rainbow, envelope, bb, keltner,
donchian, lrc, mtfma, svwap, avwap, vwap, ichimoku, alligator, chandelier

**Momentum (38)** — rsi, crsi, stochastic, stochrsi, macd, ppo, po, mom,
roc, sroc, tsi, smi, smiergodic, cci, williamsR, uo, ao, ac, cmo, trix,
kst, coppock, stc, fisher, rmi, disparity, qstick, pgo, elderray, bop,
dpo, chaikinOsc, rsidiv, demark, psy, newpsy, abratio, sonar

**Trend and strength (16)** — adx, aroon, psar, supertrend, vortex,
trendstrength, lrslope, chop, chopzone, vhf, rwi, rsquared, asi, binarywave,
tsf, cks

**Volatility (12)** — atr, tr, adr, stddev, stderror, hv, bbw, bbpb,
chaikinvol, ulcer, sigma, rvix

**Volume (24)** — obv, ad, mfi, cmf, vroc, voldelta, kvo, emv, pvt, wad,
nvi, pvi, vo, volindex, netvolume, volpct, volchange, volohlc, volzt, vr,
iii, tradevalue, volumeProfile, svp

**Structure (11)** — pivots, fractals, zigzag, fvg, orderblocks,
candlepatterns, seb, advdecline, majority, avgprice, medprice

**Cross-symbol (5)** — compareSymbol, compareSymbolPane, spread,
correlation, correlationlog

Indicators stack on each other, carry alerts, and save as templates.

## 4. Terminal features

Bar replay with paper trading · multi-chart grids linked by symbol,
interval, crosshair or time · saved layouts · depth ladder · time and sales
tape · positions with live P&L · orders dragged on the chart · alerts on
prices, indicators and your own drawn lines · object tree · indicator
templates · drawing magnet and snap · undo/redo · measurement · symbol
search · watchlist with live quotes and sparklines · fullscreen · share by
URL · typed intervals · custom intervals · colour scheme switching ·
keyboard shortcuts · PNG and PDF export · thirty languages · touch and
phone layout

## 5. What is Horizon's own (9)

These do not exist in any of the reference projects.

1. **Horizon** — 4,000-path ensemble forecast drawn as a density cloud
2. **Moving-block bootstrap** — fat tails and clustering survive the forecast
3. **GARCH(1,1) volatility** — today's turbulence carries forward and decays
4. **Conditional forecasting** — redraw from only the paths that touched a level
5. **Hindcast** — the same forecast anchored in the past, against what happened
6. **Calibration scoring** — CRPS and band coverage, published whether or not it flatters
7. **MCP server** — seven tools, so an agent drives the chart without screen-scraping
8. **Speech-to-speech voice** — tool call at 421ms, speech at 1.1s
9. **A latency panel** — HDR histograms, p50/p99 on the tick path, on screen

## 6. Measured

| | |
|---|---|
| tick to wire | p50 72µs, p99 176µs |
| aggregation | p50 2µs, p99 11µs |
| frame at 100k bars | 1.4ms (8% of a 60fps budget) |
| history held | 120,027 one-minute bars |
| snapshot size | 240KB binary against ~1.4MB of JSON |
| Horizon band coverage | 0.798 against a nominal 0.80 |
| server tests | 69 passing |

## 7. What the references have that we do not

Honest gaps, so nobody is surprised at the demo.

- **tradoor** — order book heatmap, TPO market profile, footprint order flow
  across 26 exchanges, a Telegram/Discord alert pipeline, and a scripting
  language with backtests. AGPL-3.0, so none of it could be borrowed anyway.
- **TradeCanvas** — twenty-two auxiliary chart types (equity curve, sector
  map, volatility surface) that we do not surface, and a real broker
  integration. We ship its paper broker only.
- **kandle** — strategy backtests from user scripts, and multi-chart layouts
  driven from its MCP server.
- **TradingView** — the server-side alert fabric, social publishing, and the
  screener. None of that is a charting problem.
