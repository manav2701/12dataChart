'use client';

import { useEffect, useState } from 'react';
import Avatar from '../components/Avatar';
import { apiBase } from '../lib/transport';

interface Row { symbol: string; slug: string; price: number }

function useTicker() {
  const [rows, setRows] = useState<Row[]>([]);
  useEffect(() => {
    let dead = false;
    const pull = async () => {
      try {
        const r = await fetch(`${apiBase()}/v1/symbols`);
        if (!r.ok || dead) return;
        const j = await r.json();
        if (!dead) setRows(j.symbols ?? []);
      } catch { /* the page reads fine without a live price */ }
    };
    void pull();
    const h = setInterval(pull, 2000);
    return () => { dead = true; clearInterval(h); };
  }, []);
  return rows;
}

const fmt = (n: number) =>
  n >= 1000 ? n.toLocaleString(undefined, { maximumFractionDigits: 0 })
            : n.toLocaleString(undefined, { maximumFractionDigits: 4 });

export default function Landing() {
  const rows = useTicker();

  return (
    <div className="lp">
      <header className="lp-bar">
        <a className="shell-mark" href="/">
          <span className="shell-mark-dot" />
          Horizon
        </a>
        <nav className="shell-nav">
          <a href="#terminal">Terminal</a>
          <a href="#forecast">Forecast</a>
          <a href="#agents">Agents</a>
          <a href="#voice">Voice</a>
          <a href="/bench/">Bench</a>
        </nav>
        <div className="shell-right">
          <a className="btn btn-ghost" href="/bench/">See the benchmarks</a>
          <a className="btn btn-solid" href="/terminal/">Open terminal</a>
        </div>
      </header>

      {/* ---------------- hero ---------------- */}
      <section className="hero">
        <div className="hero-glow" aria-hidden="true" />
        <div className="hero-brand">
          <img src="/brand/mark.svg" alt="" width={72} height={72} />
          <span className="hero-wordmark">Horizon</span>
        </div>
        <p className="hero-tagline">Look Beyond the Line</p>
        <p className="kicker">A new age of exploring financial charts</p>
        <h1>
          A chart a trader can read<br />
          <span className="h1-rose">and an agent can query.</span>
        </h1>
        <p className="lede">
          Horizon is one engine serving two readers. People get a terminal that pans a
          hundred thousand bars without dropping a frame. Agents get the same chart as
          JSON, over MCP, with the forecast and its score attached &mdash; not a screenshot
          to squint at.
        </p>
        <p className="hero-by">Manav Mehta</p>
        <div className="hero-cta">
          <a className="btn btn-solid btn-lg" href="/terminal/">Open the terminal</a>
          <a className="btn btn-ghost btn-lg" href="/bench/">Run the benchmarks yourself</a>
        </div>

        <div className="ticker" role="status" aria-live="off">
          {rows.length === 0 && <span className="ticker-wait">connecting to the feed&hellip;</span>}
          {rows.map((r) => (
            <a className="tick" key={r.slug} href="/terminal/">
              <span className="tick-sym">{r.symbol}</span>
              <span className="tick-px">{fmt(r.price)}</span>
            </a>
          ))}
        </div>
      </section>

      {/* ---------------- three claims ---------------- */}
      <section className="trio">
        {[
          {
            t: 'Fast because of what it is',
            b: 'Ticks arrive on a Rust engine, become bars in a preallocated ring, and leave as 48 bytes down a binary socket. No JSON on the hot path, no garbage collector in the tail.',
            n: 'p99 tick to wire: 176\u00b5s',
          },
          {
            t: 'Honest about the future',
            b: 'Horizon draws four thousand simulated paths as a density cloud, not a line. Then hindcast runs the same forecast from a point in the past so you can see how it actually did.',
            n: '80% band coverage: 0.798',
          },
          {
            t: 'Readable by machines',
            b: 'Every pixel on the chart has an endpoint behind it. An MCP server, an OpenAPI spec and an llms.txt, so a coding agent can drive the screen without screen-scraping it.',
            n: '7 MCP tools, 1 chart',
          },
        ].map((c) => (
          <article className="card" key={c.t}>
            <h3>{c.t}</h3>
            <p>{c.b}</p>
            <span className="card-n">{c.n}</span>
          </article>
        ))}
      </section>

      {/* ---------------- terminal ---------------- */}
      <section className="band" id="terminal">
        <div className="band-head">
          <p className="kicker">The terminal</p>
          <h2>Everything a desk reaches for, on one screen.</h2>
          <p className="lede">
            Twenty-five chart types, seventy-six drawing tools, a depth ladder, a tape,
            bar replay and alerts you can hang off a trendline. Built on TradeCanvas
            (MIT) so the drawing surface is proven, and fed entirely by Horizon&rsquo;s own
            engine so there is still exactly one source of a bar.
          </p>
        </div>
        <div className="grid4">
          {[
            ['Chart types', 'Candles, Heikin-Ashi, Renko, Kagi, Point & Figure, line break, range bars, equivolume, footprint and seventeen more.'],
            ['Drawing tools', 'Trendlines, rays, channels, the full Fibonacci set, Elliott waves, Gann, patterns, shapes, measurement and annotation.'],
            ['Indicators', 'A hundred and thirty-eight of them, stackable on each other, with templates you can save and reapply.'],
            ['Order flow', 'Depth ladder, time and sales tape, positions with live P&L, and orders you drag on the chart itself.'],
            ['Bar replay', 'Play a market back from any point and trade it on paper, to see whether the setup was really there.'],
            ['Layouts', 'Grids of charts linked by symbol, interval, crosshair or time. Saved, restored, shareable by URL.'],
            ['Alerts', 'Hang an alert on a price, an indicator or a line you drew. It follows the line when you move it.'],
            ['Yours to colour', 'Green and red by default, because that is what a desk expects. One switch gives you a colour-blind-safe pair, or the single-hue scheme.'],
          ].map(([t, b]) => (
            <div className="cell" key={t}>
              <h4>{t}</h4>
              <p>{b}</p>
            </div>
          ))}
        </div>
        <a className="btn btn-solid btn-lg" href="/terminal/">Open the terminal</a>
      </section>

      {/* ---------------- horizon ---------------- */}
      <section className="band band-alt" id="forecast">
        <div className="band-head">
          <p className="kicker">Horizon</p>
          <h2>A forecast shaped like an opinion, not a promise.</h2>
          <p className="lede">
            Most charts that predict draw one confident line into the future. Horizon
            runs four thousand paths through a bootstrap of the market&rsquo;s own recent
            behaviour and draws where they went &mdash; dense where outcomes cluster,
            thin where they scatter. The shape is the point.
          </p>
        </div>
        <div className="grid3">
          {[
            ['Moving-block bootstrap', 'Resampling blocks of real returns rather than drawing from a bell curve, so the fat tails and the clustering survive into the forecast.'],
            ['GARCH(1,1) volatility', 'Today\u2019s turbulence carries forward and decays, which is why the cone opens faster after a shock than after a quiet hour.'],
            ['Conditional filtering', 'Ask what the paths look like if price takes out a level first, and the cloud redraws from only the paths that did.'],
          ].map(([t, b]) => (
            <div className="cell" key={t}><h4>{t}</h4><p>{b}</p></div>
          ))}
        </div>

        <div className="proof">
          <div className="proof-text">
            <h3>And then it marks its own homework.</h3>
            <p>
              A forecast nobody scores is decoration. Hindcast anchors the same model
              N bars into the past, where the answer is already known, and draws the
              cone against what actually happened. Over forty anchors on BTC one-minute
              bars, the nominal 80% band contained the real path 79.8% of the time.
            </p>
            <p className="muted">
              The terminal step is harder and the honest number is lower &mdash; 72.5%.
              Both are on the page, because a calibration figure you only quote when
              it flatters you is not a calibration figure.
            </p>
          </div>
          <div className="proof-stats">
            <div><b>0.798</b><span>pointwise coverage, 80% band</span></div>
            <div><b>4,000</b><span>paths per forecast</span></div>
            <div><b>CRPS</b><span>scored, not eyeballed</span></div>
          </div>
        </div>
        <a className="btn btn-ghost btn-lg" href="/forecast/">Open the Forecast view</a>
      </section>

      {/* ---------------- agents ---------------- */}
      <section className="band" id="agents">
        <div className="band-head">
          <p className="kicker">For agents</p>
          <h2>The same chart, without the pixels.</h2>
          <p className="lede">
            An agent asked to look at a chart should not be handed a PNG. Every view in
            Horizon has a structured twin: the bars, the indicators, the levels, the
            forecast and its calibration, all as JSON an agent can reason over.
          </p>
        </div>
        <div className="grid3">
          {[
            ['MCP', 'A Streamable HTTP server with seven tools. Point Claude Code, Cursor or any MCP client at it and it can drive the chart.', '/mcp'],
            ['REST + SSE', 'Bars, state, levels, horizon, hindcast and calibration over plain HTTP, with an OpenAPI spec generated from the routes.', '/openapi.json'],
            ['llms.txt', 'The whole surface described in one file, so an agent with no tooling can still learn what it is allowed to ask for.', '/llms.txt'],
          ].map(([t, b, href]) => (
            <a className="cell cell-link" key={t} href={href}>
              <h4>{t}</h4><p>{b}</p>
              <span className="cell-go">{href} &rarr;</span>
            </a>
          ))}
        </div>
      </section>

      {/* ---------------- voice ---------------- */}
      <section className="band band-alt" id="voice">
        <div className="voice-wrap">
          <div className="voice-av"><Avatar emotion="happy" size={168} /></div>
          <div className="voice-copy">
            <p className="kicker">Voice</p>
            <h2>Talk to it the way you&rsquo;d talk to a colleague.</h2>
            <p className="lede">
              Not dictation. A speech-to-speech agent that hears you mid-sentence, can be
              interrupted, and changes the chart while it answers. Say &ldquo;brother, put
              ethereum on fifteen minute with bollinger&rdquo; and the screen moves before
              it finishes replying.
            </p>
            <p className="muted">
              Measured on the live socket: the tool call fires 421ms after you stop
              talking, and the reply starts speaking at 1.1 seconds.
            </p>
            <a className="btn btn-solid" href="/terminal/">Try it in the terminal</a>
          </div>
        </div>
      </section>

      <footer className="lp-foot">
        <span>Horizon &mdash; real-time market charts for people and agents.</span>
        <span className="muted">
          Rust &middot; Tokio &middot; Axum &middot; binary WebSocket &middot; Next.js &middot; TradeCanvas (MIT)
        </span>
      </footer>
    </div>
  );
}
