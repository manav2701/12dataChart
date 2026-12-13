'use client';

import { useEffect, useState } from 'react';
import { apiBase } from '../../lib/transport';

const SNIPPETS: [string, string, string][] = [
  ['Claude Code', 'Point an MCP client at the running server and it can drive the chart.',
   'claude mcp add horizon --transport http \\\n  http://localhost:8080/mcp'],
  ['Bars as JSON', 'The same candles the terminal is drawing, nothing rendered.',
   "curl 's/v1/chart/BTC-USD?interval=1min&limit=3'"],
  ['The forecast', 'Quantile bands, the density grid and the model that made them.',
   "curl 's/v1/horizon/BTC-USD?steps=60'"],
  ['Marking its own work', 'The same forecast anchored 240 bars back, against what happened.',
   "curl 's/v1/horizon/BTC-USD/hindcast?back=240'"],
];

export default function AgentsPage() {
  const [state, setState] = useState<string>('loading\u2026');

  useEffect(() => {
    let dead = false;
    fetch(`${apiBase()}/v1/chart/BTC-USD/state?interval=1min`)
      .then((r) => r.json())
      .then((j) => { if (!dead) setState(JSON.stringify(j, null, 2).slice(0, 1400)); })
      .catch(() => { if (!dead) setState('the engine is not answering'); });
    return () => { dead = true; };
  }, []);

  return (
    <div className="lp">
      <header className="lp-bar">
        <a className="shell-mark" href="/"><span className="shell-mark-dot" />Horizon</a>
        <nav className="shell-nav">
          <a href="/terminal/">Terminal</a>
          <a href="/forecast/">Forecast</a>
          <a href="/replay/">Replay</a>
          <a href="/automations/">Automations</a>
          <a href="/agents/" className="on">Agents</a>
        </nav>
        <div className="shell-right">
          <a className="btn btn-solid" href="/terminal/">Open terminal</a>
        </div>
      </header>

      <section className="hero">
        <div className="hero-glow" aria-hidden="true" />
        <p className="kicker">For agents</p>
        <h1>Hand a model <span className="h1-rose">the chart, not a picture of it.</span></h1>
        <p className="lede">
          A screenshot asks a model to do optical character recognition on a candle.
          Every view in Horizon has a structured twin instead: the bars, the indicators,
          the levels, the forecast and how well that forecast has been scoring.
        </p>
      </section>

      <section className="band">
        <div className="grid4">
          {SNIPPETS.map(([t, b, code]) => (
            <div className="cell" key={t}>
              <h4>{t}</h4>
              <p>{b}</p>
              <pre className="snip">{code.replace(/\bs\//g, `${apiBase()}/`)}</pre>
            </div>
          ))}
        </div>
      </section>

      <section className="band band-alt">
        <div className="band-head">
          <p className="kicker">Live</p>
          <h2>This is what an agent sees right now.</h2>
          <p className="lede">
            Not a sample. This is <code>/v1/chart/BTC-USD/state</code> on the running
            engine, read when the page loaded: the trend, the levels and where price
            sits in its own recent range, already reasoned about.
          </p>
        </div>
        <pre className="snip snip-big">{state}</pre>
      </section>

      <footer className="lp-foot">
        <span>Horizon &mdash; real-time market charts for people and agents.</span>
        <span className="muted">MCP &middot; OpenAPI &middot; SSE &middot; llms.txt</span>
      </footer>
    </div>
  );
}
