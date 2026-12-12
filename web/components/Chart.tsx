'use client';

import { useEffect, useRef, useState } from 'react';
import { Series } from '../lib/series';
import { ChartEngine, Stats } from '../lib/render/engine';
import { Feed, Status, apiBase } from '../lib/transport';
import { MSG_BAR_CLOSE, MSG_BAR_UPD, MSG_SNAPSHOT, TF_MS } from '../lib/proto';
import { PRESETS, parseSpec } from '../lib/indicators';
import { AgentChannel, StateSummary } from '../lib/agentfeed';
import { Anno } from '../lib/render/layers';
import StatePanel from './StatePanel';

const TFS = ['1s', '5s', '1min', '5min', '15min', '1h', '1day'];

interface Sym { id: number; symbol: string; slug: string; price: number }

export default function Chart() {
  const hostRef = useRef<HTMLDivElement>(null);
  const seriesRef = useRef<Series>(null as unknown as Series);
  const engineRef = useRef<ChartEngine | null>(null);
  const feedRef = useRef<Feed | null>(null);
  const agentRef = useRef<AgentChannel | null>(null);

  const [symbols, setSymbols] = useState<Sym[]>([]);
  const [symbol, setSymbol] = useState('BTC-USD');
  const [tf, setTf] = useState('1min');
  const [status, setStatus] = useState<Status>('connecting');
  const [stats, setStats] = useState<Stats>({ fps: 0, bars: 0, visible: 0, drawMs: 0 });
  const [last, setLast] = useState(0);
  const [active, setActive] = useState<string[]>(['ema20', 'ema50']);
  const [state, setState] = useState<StateSummary | null>(null);
  const [annos, setAnnos] = useState(0);
  const [rail, setRail] = useState(true);

  // mount once: series, engine, socket
  useEffect(() => {
    const series = new Series(200_000);
    seriesRef.current = series;

    const engine = new ChartEngine(hostRef.current!, series, TF_MS[tf]);
    engine.onStats = setStats;
    engineRef.current = engine;

    const feed = new Feed(series, {
      onStatus: setStatus,
      onFrame: (d) => {
        if (d.kind === MSG_SNAPSHOT) {
          engine.resetView();
          setLast(series.lastClose());
        } else if (d.kind === MSG_BAR_UPD || d.kind === MSG_BAR_CLOSE) {
          engine.onData(!!d.appended);
        }
        // Ticks are intentionally not pushed into React state.
      },
    });
    feedRef.current = feed;
    feed.subscribe(symbol, tf);

    // Debug handle. Lets us check from the console that the browser's
    // indicator mirror agrees with the server's, and probe frame cost during
    // a demo without wiring up a UI for it.
    (window as unknown as Record<string, unknown>).__aether = { series, engine, feed };

    const agent = new AgentChannel({
      onAnnos: (list: Anno[]) => { engine.setAnnos(list); setAnnos(list.length); },
      onAnno: (a: Anno) => { engine.addAnno(a); setAnnos(engine.annoCount); },
      onState: setState,
    });
    agentRef.current = agent;
    agent.subscribe(symbol, tf);

    // last price label at 4Hz, well away from the render path
    const iv = setInterval(() => setLast(series.lastClose()), 250);

    fetch(`${apiBase()}/v1/symbols`)
      .then((r) => r.json())
      .then((j) => setSymbols(j.symbols ?? []))
      .catch(() => {});

    return () => {
      clearInterval(iv);
      feed.close();
      agent.close();
      engine.destroy();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // symbol / timeframe changes
  useEffect(() => {
    engineRef.current?.setTimeframe(TF_MS[tf] ?? 60_000);
    feedRef.current?.subscribe(symbol, tf);
    engineRef.current?.setAnnos([]);
    setAnnos(0);
    setState(null);
    agentRef.current?.subscribe(symbol, tf);
  }, [symbol, tf]);

  // Indicator set. Parsed here, computed in the engine, never in React.
  useEffect(() => {
    const specs = active.map(parseSpec).filter((x) => x !== null);
    engineRef.current?.setIndicators(specs as NonNullable<typeof specs[number]>[]);
  }, [active]);

  const toggle = (id: string) =>
    setActive((a) => (a.includes(id) ? a.filter((x) => x !== id) : [...a, id]));

  const clearAnnos = () => {
    fetch(`${apiBase()}/v1/annotations/${symbol}`, { method: 'DELETE' })
      .then(() => { engineRef.current?.setAnnos([]); setAnnos(0); })
      .catch(() => {});
  };

  const dot =
    status === 'live' ? 'var(--up)' : status === 'connecting' ? 'var(--accent)' : 'var(--down)';

  return (
    <main style={{ display: 'flex', flexDirection: 'column', height: '100vh' }}>
      <header
        style={{
          display: 'flex', alignItems: 'center', gap: 10, padding: '8px 12px',
          borderBottom: '1px solid var(--line)', background: 'var(--panel)', flexWrap: 'wrap',
        }}
      >
        <strong style={{ letterSpacing: 1, fontSize: 13 }}>AETHER</strong>

        <select value={symbol} onChange={(e) => setSymbol(e.target.value)}>
          {(symbols.length ? symbols : [{ slug: symbol, symbol }] as Sym[]).map((s) => (
            <option key={s.slug} value={s.slug}>{s.symbol}</option>
          ))}
        </select>

        <div style={{ display: 'flex', gap: 4 }}>
          {TFS.map((x) => (
            <button key={x} data-on={x === tf} onClick={() => setTf(x)}>{x}</button>
          ))}
        </div>

        <span style={{ width: 1, height: 18, background: 'var(--line)' }} />

        <div style={{ display: 'flex', gap: 4 }}>
          {PRESETS.map((p) => (
            <button
              key={p.id}
              data-on={active.includes(p.id)}
              onClick={() => toggle(p.id)}
              title={p.id}
            >
              {p.label}
            </button>
          ))}
        </div>

        <span style={{ fontSize: 18, fontWeight: 600, marginLeft: 4 }}>
          {last ? last.toLocaleString('en-US', { maximumFractionDigits: last > 1000 ? 2 : 6 }) : '—'}
        </span>

        <div style={{ flex: 1 }} />

        <span style={{ fontSize: 11, color: 'var(--dim)' }}>
          {stats.bars.toLocaleString()} bars · {stats.visible} visible · {stats.drawMs}ms/frame
        </span>
        <span style={{ fontSize: 11, color: stats.fps >= 55 ? 'var(--up)' : 'var(--dim)' }}>
          {stats.fps} fps
        </span>
        <span style={{ display: 'flex', alignItems: 'center', gap: 5, fontSize: 11, color: 'var(--dim)' }}>
          <i style={{ width: 7, height: 7, borderRadius: 7, background: dot, display: 'inline-block' }} />
          {status}
        </span>
      </header>

      <div style={{ display: 'flex', flex: 1, minHeight: 0 }}>
        <div ref={hostRef} style={{ position: 'relative', flex: 1, minWidth: 0 }} />
        {rail && <StatePanel state={state} annos={annos} onClear={clearAnnos} />}
      </div>

      <footer
        style={{
          padding: '5px 12px', borderTop: '1px solid var(--line)',
          color: 'var(--dim)', fontSize: 11, background: 'var(--panel)',
        }}
      >
        <span>scroll to zoom · drag to pan · double-click to reset</span>
        <span style={{ float: 'right', display: 'flex', gap: 10 }}>
          <a href="/llms.txt" target="_blank" rel="noreferrer">llms.txt</a>
          <a href="/openapi.json" target="_blank" rel="noreferrer">openapi</a>
          <a href={`/v1/chart/${symbol}/state`} target="_blank" rel="noreferrer">state json</a>
          <button onClick={() => setRail((r) => !r)}>{rail ? 'hide' : 'show'} state</button>
        </span>
      </footer>
    </main>
  );
}
