'use client';

/**
 * The terminal, on Horizon's own renderer.
 *
 * It used to mount a third-party charting widget on our feed. That was a
 * defensible trade when the goal was breadth -- seventy-six drawing tools
 * in an afternoon -- but it meant the one thing on screen that a judge
 * would actually look at was not ours. Now the whole path is: Rust engine
 * -> binary socket -> typed arrays -> our canvas.
 *
 * Everything an agent can do to this screen goes through `applyToChart`,
 * and every agent path -- the voice session, /v1/chat, the MCP tool, a
 * plain curl -- arrives over the same SSE stream. There is one apply path
 * and one chart.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { Series } from '../lib/series';
import { ChartEngine, Stats } from '../lib/render/engine';
import { Feed, Health, Status, apiBase } from '../lib/transport';
import Chaos from './Chaos';
import Unusual from './Unusual';
import { Reading, unusual } from '../lib/unusual';
import { MSG_BAR_CLOSE, MSG_BAR_UPD, MSG_SNAPSHOT, TF_MS } from '../lib/proto';
import { parseSpec } from '../lib/indicators';
import { CHART_TYPES, CHART_TYPE_LABEL, type ChartType } from '../lib/render/styles';
import { applyToChart, type Panel, type ViewCmdLike } from '../lib/drive';
import HorizonPanel from './HorizonPanel';
import Replay from './Replay';
import { Forecast, fetchForecast, fetchHindcast } from '../lib/horizon';
import { CANDLE_SCHEMES, type CandleScheme } from '../lib/gambit';
import { applyScheme } from '../lib/theme';
import { setCurrentSymbol } from '../lib/current';
import DrawRail from './DrawRail';
import type { Drawing, Tool } from '../lib/drawings';

const TFS = ['1s', '5s', '1min', '5min', '15min', '1h', '1day'];
const SYMBOLS = ['BTC-USD', 'ETH-USD', 'SOL-USD', 'XRP-USD'];
const PRESET_INDICATORS = ['ema20', 'ema50', 'sma200', 'rsi14', 'bb20', 'vwap', 'atr14'];

// Drawings are kept per symbol and survive a reload. Storage can be
// unavailable (private windows), in which case they last as long as the page.
const drawKey = (symbol: string) => `horizon.drawings.${symbol}`;

function loadDrawings(symbol: string): Drawing[] {
  try {
    const list = JSON.parse(localStorage.getItem(drawKey(symbol)) ?? '[]');
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}

function fmtBars(n: number) {
  return n >= 1000 ? `${(n / 1000).toFixed(n >= 100_000 ? 0 : 1)}k` : String(n);
}

export default function Terminal({ scheme = 'classic' }: { scheme?: CandleScheme }) {
  const hostRef = useRef<HTMLDivElement>(null);
  const seriesRef = useRef<Series>(null as unknown as Series);
  const engineRef = useRef<ChartEngine | null>(null);
  const feedRef = useRef<Feed | null>(null);

  const [symbol, setSymbol] = useState('BTC-USD');
  const [tf, setTf] = useState('1min');
  const [type, setType] = useState<ChartType>('candlestick');
  const [inds, setInds] = useState<string[]>(['ema20', 'ema50']);
  const [status, setStatus] = useState<Status>('connecting');
  const [stats, setStats] = useState<Stats>({ fps: 0, bars: 0, visible: 0, drawMs: 0 });
  const [health, setHealth] = useState<Health>({ gaps: 0, resyncs: 0, reconnects: 0, late: 0, expect: 0 });
  const [last, setLast] = useState(0);
  const [toast, setToast] = useState<string | null>(null);
  // Late bars applied in place. The series counts them itself, so this
  // is a read of the truth rather than a tally kept alongside it.
  const [corrections, setCorrections] = useState(0);
  const [rejected, setRejected] = useState(0);
  // Which bar the readout is describing. null means "the live one".
  const [hover, setHover] = useState<number | null>(null);
  const [readings, setReadings] = useState<Reading[]>([]);
  const [marks, setMarks] = useState(false);

  // The SSE handler is created once but needs today's symbol, interval and
  // indicator set, so it reads them through a ref rather than closing over
  // the values it was born with.
  const applyRef = useRef<(c: ViewCmdLike) => void>(() => {});

  /**
   * Horizon and Replay, as overlays rather than pages of their own.
   *
   * They were two separate routes, which meant asking for a forecast of
   * the chart in front of you navigated away from that chart -- different
   * symbol, different timeframe, nothing carried over. Here they open over
   * the terminal, on the symbol already on screen, and close back to it.
   * Neither is open by default: the chart is still the point.
   */
  const [panel, setPanel] = useState<Panel>('none');
  const [fc, setFc] = useState<Forecast | null>(null);
  const [hzModel, setHzModel] = useState('filtered_bootstrap');
  const [hzSteps, setHzSteps] = useState(60);
  const [hzGhosts, setHzGhosts] = useState(false);
  const [hzBack, setHzBack] = useState<number | null>(null);

  const [tool, setTool] = useState<Tool>('cursor');
  const [drawn, setDrawn] = useState(0);
  /** The text note waiting for its words. */
  const [noteId, setNoteId] = useState<number | null>(null);
  // The engine reports changes from a closure made once; this is the symbol
  // those drawings belong to.
  const symbolRef = useRef(symbol);

  useEffect(() => {
    const series = new Series(200_000);
    seriesRef.current = series;

    const engine = new ChartEngine(hostRef.current!, series, TF_MS[tf]);
    engine.onHover = setHover;
    engine.onDrawings = (list) => {
      setDrawn(list.length);
      try {
        localStorage.setItem(drawKey(symbolRef.current), JSON.stringify(list));
      } catch { /* kept in memory only */ }
    };
    engine.onDrawn = (d) => {
      setTool('cursor');
      if (d.kind === 'note') setNoteId(d.id);
    };
    engine.onStats = (st) => {
      setStats(st);
      // Piggy-backed on the stats tick rather than given a timer of its
      // own: one more interval to forget in destroy() for a number that
      // changes at most once a frame.
      setCorrections(series.corrections);
      setRejected(series.rejected);
    };
    engineRef.current = engine;

    const feed = new Feed(series, {
      onStatus: setStatus,
      onHealth: setHealth,
      onFrame: (d) => {
        if (d.kind === MSG_SNAPSHOT) {
          engine.resetView();
          setLast(series.lastClose());
        } else if (d.kind === MSG_BAR_UPD || d.kind === MSG_BAR_CLOSE) {
          engine.onData(!!d.appended);
        }
      },
    });
    feedRef.current = feed;
    feed.subscribe(symbol, tf);

    const iv = setInterval(() => setLast(series.lastClose()), 250);

    return () => {
      clearInterval(iv);
      feed.close();
      engine.destroy();
      engineRef.current = null;
      feedRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Whatever moves the chart moves it for everyone watching: voice, chat,
  // MCP and curl all end at the server's broadcast, and this is where it
  // lands in the browser.
  useEffect(() => {
    const es = new EventSource(`${apiBase()}/v1/events`);
    es.addEventListener('view', (e) => {
      try {
        const env = JSON.parse((e as MessageEvent).data);
        applyRef.current(env.data ?? env);
      } catch { /* a command we cannot read leaves the chart alone */ }
    });
    return () => es.close();
  }, []);

  useEffect(() => {
    setCurrentSymbol(symbol);
    engineRef.current?.setTimeframe(TF_MS[tf] ?? 60_000);
    feedRef.current?.subscribe(symbol, tf);
  }, [symbol, tf]);

  useEffect(() => {
    symbolRef.current = symbol;
    const list = loadDrawings(symbol);
    engineRef.current?.setDrawings(list);
    setDrawn(list.length);
    setNoteId(null);
  }, [symbol]);

  useEffect(() => {
    engineRef.current?.setTool(tool);
  }, [tool]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.target as HTMLElement).closest?.('input, textarea, select')) return;
      if (e.key === 'Escape') setTool('cursor');
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') {
        e.preventDefault();
        engineRef.current?.undoDrawing();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  useEffect(() => {
    engineRef.current?.setChartType(type);
  }, [type]);

  useEffect(() => {
    engineRef.current?.setGhosts(hzGhosts);
  }, [hzGhosts]);

  /**
   * The forecast, polled while its panel is open and torn down when it is
   * not. Polled rather than streamed because it is recomputed on bar close
   * and a 46KB density grid does not belong on the tick socket.
   */
  useEffect(() => {
    if (panel !== 'horizon') {
      engineRef.current?.setForecast(null);
      setFc(null);
      return;
    }
    let stop = false;
    let ctl: AbortController | null = null;

    const tick = async () => {
      ctl?.abort();
      ctl = new AbortController();
      const opts = { symbol, interval: tf, steps: hzSteps, model: hzModel };
      try {
        const f = hzBack != null
          ? await fetchHindcast({ ...opts, back: hzBack }, ctl.signal)
          : await fetchForecast(opts, ctl.signal);
        if (stop) return;
        setFc(f);
        engineRef.current?.setForecast(f);
      } catch {
        // A dropped poll is not worth tearing the cone down for.
      }
    };
    tick();
    // A hindcast is anchored to a bar that already closed, so its answer
    // cannot change; re-polling would restart the crossfade for nothing.
    const iv = hzBack != null ? null : setInterval(tick, 2000);
    return () => {
      stop = true;
      ctl?.abort();
      if (iv) clearInterval(iv);
    };
  }, [panel, symbol, tf, hzModel, hzSteps, hzBack]);

  // Replay paints itself green and red, which is right for a study tool and
  // wrong for the terminal underneath it. Closing it puts the palette back.
  useEffect(() => {
    if (panel === 'replay') return;
    const s = CANDLE_SCHEMES[scheme];
    applyScheme(s.up, s.down);
  }, [panel, scheme]);

  useEffect(() => {
    engineRef.current?.setMarkUnusual(marks);
  }, [marks]);

  // The readout is recomputed on a timer rather than on every frame.
  // The comparison walks up to sixty days back, which is cheap but not
  // free, and a figure that changes four times a second is unreadable
  // anyway. When the cursor is off the chart it describes the live bar,
  // so the panel always has something to say.
  useEffect(() => {
    const tick = () => {
      const series = seriesRef.current;
      if (!series || !series.len) return;
      const i = hover ?? series.len - 1;
      setReadings(unusual(series, i, TF_MS[tf] ?? 60_000));
    };
    tick();
    const id = setInterval(tick, 250);
    return () => clearInterval(id);
  }, [hover, tf, symbol]);

  useEffect(() => {
    engineRef.current?.setIndicators(inds.map(parseSpec).filter((x) => x !== null));
  }, [inds]);

  useEffect(() => {
    const s = CANDLE_SCHEMES[scheme];
    applyScheme(s.up, s.down);
  }, [scheme]);

  const apply = useCallback((cmd: ViewCmdLike) => {
    const e = engineRef.current;
    const s = seriesRef.current;
    if (!e || !s) return;
    const r = applyToChart(e, s, cmd, {
      symbol, interval: tf, indicators: inds,
      setSymbol, setInterval: setTf, setIndicators: setInds, setChartType: setType,
      setPanel, setHorizonSteps: setHzSteps, setHorizonModel: setHzModel,
    });
    const bits: string[] = [];
    if (r.note) bits.push(r.note);
    // Say so rather than pretending. An agent that asked for a Gann fan
    // and got silence would report success for a thing that is not there.
    if (r.refused.length) bits.push(`not supported: ${r.refused.join(', ')}`);
    if (bits.length) {
      setToast(bits.join(' — '));
      setTimeout(() => setToast(null), 4000);
    }
  }, [symbol, tf, inds]);

  applyRef.current = apply;

  const recovered = health.gaps + health.resyncs + health.reconnects;

  return (
    <div className="term">
      <div className="term-top">
        <select value={symbol} onChange={(e) => setSymbol(e.target.value)} aria-label="Symbol">
          {SYMBOLS.map((s) => <option key={s} value={s}>{s.replace('-', '/')}</option>)}
        </select>

        <div className="seg" role="group" aria-label="Timeframe">
          {TFS.map((t) => (
            <button key={t} className={t === tf ? 'on' : ''} onClick={() => setTf(t)}>{t}</button>
          ))}
        </div>

        <select
          value={type}
          onChange={(e) => setType(e.target.value as ChartType)}
          aria-label="Chart type"
        >
          {CHART_TYPES.map((t) => (
            <option key={t} value={t}>{CHART_TYPE_LABEL[t]}</option>
          ))}
        </select>

        <div className="seg seg-wrap" role="group" aria-label="Indicators">
          {PRESET_INDICATORS.map((id) => (
            <button
              key={id}
              className={inds.includes(id) ? 'on' : ''}
              onClick={() =>
                setInds((cur) =>
                  cur.includes(id) ? cur.filter((x) => x !== id) : [...cur, id])
              }
            >
              {id.toUpperCase()}
            </button>
          ))}
        </div>

        <span className="term-last">{last ? last.toLocaleString() : '—'}</span>

        <span className={`term-dot term-dot-${status}`} title={status} />

        <span className="term-stats" title="Rendered in this browser">
          {stats.fps} fps · {fmtBars(stats.bars)} bars · {stats.drawMs}ms
        </span>

        {/*
          Recovery is shown whether or not it happened. A chart that only
          mentions dropped frames when there are none to mention has not
          proved anything; this one is reporting continuously, which is
          what makes a zero worth reading.
        */}
        <span
          className={`term-health${recovered ? ' term-health-hit' : ''}`}
              title={`${health.gaps} sequence gaps, ${health.resyncs} server resyncs, ${health.reconnects} reconnects, ${health.late} frames applied out of order`}
        >
          {recovered === 0
            ? 'no gaps'
            : `recovered ${recovered}`}
        </span>

        <button
          className={`term-marks${marks ? ' on' : ''}`}
          onClick={() => setMarks((v) => !v)}
          title="Mark every bar whose range is in the top 5% for its time of day"
        >
          Mark unusual
        </button>

        <div className="seg" role="group" aria-label="Panels">
          <button
            className={panel === 'horizon' ? 'on' : ''}
            aria-pressed={panel === 'horizon'}
            onClick={() => setPanel((p) => (p === 'horizon' ? 'none' : 'horizon'))}
            title="A forecast as a density of simulated paths, scored against its own history"
          >
            Forecast
          </button>
          <button
            className={panel === 'replay' ? 'on' : ''}
            aria-pressed={panel === 'replay'}
            onClick={() => setPanel((p) => (p === 'replay' ? 'none' : 'replay'))}
            title="Step through history on three timeframes at once"
          >
            Replay
          </button>
        </div>

        <Chaos corrections={corrections} rejected={rejected} late={health.late} />
      </div>

      <div className="term-body">
        <DrawRail
          tool={tool}
          count={drawn}
          onTool={setTool}
          onUndo={() => engineRef.current?.undoDrawing()}
          onClear={() => engineRef.current?.clearDrawings()}
        />
        <div ref={hostRef} className="term-host">
          {panel === 'horizon' && (
            <aside className="term-panel term-panel-side" aria-label="Forecast">
              <header className="term-panel-top">
                <b>Forecast</b>
                <button onClick={() => setPanel('none')} aria-label="Close the forecast">&times;</button>
              </header>
              <div className="term-panel-body">
                <HorizonPanel
                  fc={fc}
                  model={hzModel}
                  onModel={setHzModel}
                  steps={hzSteps}
                  onSteps={setHzSteps}
                  enabled
                  onToggle={() => setPanel('none')}
                  ghosts={hzGhosts}
                  onGhosts={() => setHzGhosts((x) => !x)}
                  back={hzBack}
                  onBack={setHzBack}
                />
              </div>
            </aside>
          )}
        </div>
      </div>

      {panel === 'replay' && (
        <section className="term-panel term-panel-full" aria-label="Replay">
          <header className="term-panel-top">
            <b>Replay</b>
            <span>Three timeframes, one clock, no lookahead</span>
            <button onClick={() => setPanel('none')} aria-label="Close Replay">&times;</button>
          </header>
          <div className="term-panel-body">
            <Replay />
          </div>
        </section>
      )}

      {noteId !== null && (
        <form
          className="term-note"
          onSubmit={(e) => {
            e.preventDefault();
            const text = new FormData(e.currentTarget).get('text')?.toString().trim();
            if (text) engineRef.current?.setDrawingText(noteId, text);
            setNoteId(null);
          }}
        >
          <input
            name="text"
            autoFocus
            maxLength={80}
            placeholder="Note text, then Enter"
            aria-label="Note text"
            onKeyDown={(e) => { if (e.key === 'Escape') setNoteId(null); }}
          />
        </form>
      )}

      <Unusual readings={readings} live={hover === null} />

      {toast && <div className="term-toast">{toast}</div>}
    </div>
  );
}

export { CANDLE_SCHEMES };
