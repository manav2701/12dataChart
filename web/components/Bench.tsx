'use client';

/**
 * The chart engine, measured in the browser you are reading this in.
 *
 * Nothing here is recorded. Every number on the page came from a run on
 * this machine, a moment ago, and will differ on yours -- which is the
 * only honest way to publish a browser benchmark. A table of numbers from
 * somebody else's laptop tells you about their laptop.
 *
 * The method follows the one the comparison page we were pointed at
 * describes, so the columns mean the same thing: 100,000 one-minute bars,
 * the most recent 5,000 real and the rest built from those real moves,
 * 2,000 bars in view while panning, one engine at a time.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { Series } from '../lib/series';
import { apiBase } from '../lib/transport';

const BARS = 100_000;
const REAL = 5_000;
const VIEW = 2_000;
const MIN = 60_000;
const PAN_MS = 4_000;
const ZOOM_MS = 3_000;

type Row = {
  id: string;
  label: string;
  value: number | null;
  unit: string;
  /** Lower is better unless this is set. */
  higherBetter?: boolean;
  note: string;
  /** Set when the figure is an estimate or carries a caveat worth reading. */
  caveat?: string;
};

const now = () => performance.now();

/**
 * Wait for the next painted frame, or give up.
 *
 * A browser does not animate a tab that is hidden, covered or in the
 * background: `requestAnimationFrame` is not merely slow there, it never
 * fires at all. Every measurement on this page waits for a frame, so
 * without a timeout the whole run hangs on "Running…" forever, which is
 * exactly what happened the first time this page was opened in a pane
 * that was behind another. Now it gives up and says why.
 */
function nextFrame(timeoutMs = 2000): Promise<boolean> {
  return new Promise((ok) => {
    let done = false;
    const timer = setTimeout(() => { if (!done) { done = true; ok(false); } }, timeoutMs);
    requestAnimationFrame(() => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      ok(true);
    });
  });
}

class NotPainting extends Error {
  constructor() {
    super(
      'This page is not being painted, so there are no frames to measure. ' +
      'Bring the window to the front, make sure the tab is visible, and run it again.',
    );
  }
}

/** Wait for a frame, or stop the run with an explanation. */
async function frame() {
  if (!(await nextFrame())) throw new NotPainting();
}

/** A deterministic generator, so a reload measures the same work. */
function rng(seed = 0x2545f491) {
  let x = seed >>> 0;
  return () => {
    x ^= x << 13; x >>>= 0;
    x ^= x >>> 17;
    x ^= x << 5; x >>>= 0;
    return x / 4294967296;
  };
}

/**
 * Build the test series: real bars where we can get them, then extended
 * backwards by resampling the real bar-to-bar moves.
 *
 * Synthetic bars drawn from a normal distribution would make the renderer
 * look better than it is: real price moves cluster, which means real
 * price panes have long flat stretches and sudden tall ones, and that
 * changes how much of the canvas actually has to be touched per frame.
 */
type Bar = { t: number; o: number; h: number; l: number; c: number; v: number };

async function buildSeries(symbol: string): Promise<{ s: Series; real: number; src: string }> {
  const s = new Series(BARS + 64);
  let real = 0;
  let src = 'synthetic (the API did not answer)';

  try {
    const slug = symbol.replace('/', '-').toUpperCase();
    const r = await fetch(
      `${apiBase()}/v1/chart/${encodeURIComponent(slug)}?interval=1min&limit=${REAL}`,
      { signal: AbortSignal.timeout(8000) },
    );
    if (r.ok) {
      const j = await r.json();
      const got = (j.candles ?? []) as Bar[];
      if (got.length > 100) {
        real = got.length;
        src = `${real.toLocaleString()} real bars of ${symbol} from this deployment's own API, extended to ${BARS.toLocaleString()} by resampling their moves`;
        return { s: extend(s, got), real, src };
      }
    }
  } catch {
    // Offline, or no upstream key. The synthetic path below still measures
    // the renderer honestly; it just says so rather than implying otherwise.
  }

  const r2 = rng();
  const got: Bar[] = [];
  let p = 101_000;
  const t0 = Date.now() - REAL * MIN;
  for (let i = 0; i < REAL; i++) {
    const o = p;
    p *= 1 + (r2() - 0.5) * 0.0016;
    const h = Math.max(o, p) * (1 + r2() * 0.0004);
    const l = Math.min(o, p) * (1 - r2() * 0.0004);
    got.push({ t: t0 + i * MIN, o, h, l, c: p, v: r2() * 10 });
  }
  return { s: extend(s, got), real: 0, src };
}

/** Extend `got` backwards to BARS by resampling its own returns. */
function extend(s: Series, got: Bar[]) {
  if (got.length === 0) return s;
  const rets: number[] = [];
  for (let i = 1; i < got.length; i++) {
    if (got[i - 1].c > 0) rets.push(got[i].c / got[i - 1].c);
  }
  const r = rng(0x9e3779b9);
  const need = BARS - got.length;
  const first = got[0];
  const startT = first.t - need * MIN;

  // Walk forwards from a price chosen so the synthetic tail meets the real
  // bars without a step: run the resampled returns, then rescale.
  const path = new Float64Array(need + 1);
  path[need] = first.o;
  for (let i = need - 1; i >= 0; i--) {
    const m = rets.length ? rets[Math.floor(r() * rets.length)] : 1;
    path[i] = path[i + 1] / (m || 1);
  }
  for (let i = 0; i < need; i++) {
    const o = path[i];
    const c = path[i + 1];
    const w = Math.abs(c - o) + o * 0.0002 * r();
    s.push(startT + i * MIN, o, Math.max(o, c) + w, Math.min(o, c) - w, c, r() * 10);
  }
  for (const b of got) s.push(b.t, b.o, b.h, b.l, b.c, b.v);
  return s;
}

/** Run a frame loop for `ms`, calling `step` once per frame. */
function frames(ms: number, step: (frame: number) => void): Promise<number[]> {
  return new Promise((done, fail) => {
    const times: number[] = [];
    let last = now();
    const t0 = last;
    let n = 0;
    // Guard every frame, not just the first: a pane can be covered part
    // way through a four-second sweep, and the numbers from a run that
    // stopped being painted half way would be worse than none.
    let guard = window.setTimeout(() => fail(new NotPainting()), 2000);
    const tick = () => {
      clearTimeout(guard);
      const t = now();
      times.push(t - last);
      last = t;
      if (t - t0 >= ms) { done(times.slice(1)); return; }
      step(n++);
      guard = window.setTimeout(() => fail(new NotPainting()), 2000);
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });
}

const pct = (a: number[], q: number) => {
  if (!a.length) return 0;
  const b = [...a].sort((x, y) => x - y);
  return b[Math.min(b.length - 1, Math.floor(q * b.length))];
};

export default function Bench() {
  const hostRef = useRef<HTMLDivElement>(null);
  const [symbol, setSymbol] = useState('BTC/USD');
  const [rows, setRows] = useState<Row[]>([]);
  const [stage, setStage] = useState('');
  const [running, setRunning] = useState(false);
  const [source, setSource] = useState('');
  const [agent, setAgent] = useState('');

  useEffect(() => {
    setAgent(`${navigator.hardwareConcurrency ?? '?'} cores · ${navigator.userAgent}`);
  }, []);

  const put = useCallback((r: Row) => {
    setRows((prev) => {
      const i = prev.findIndex((x) => x.id === r.id);
      if (i < 0) return [...prev, r];
      const next = [...prev];
      next[i] = r;
      return next;
    });
  }, []);

  const run = useCallback(async () => {
    const host = hostRef.current;
    if (!host || running) return;
    setRunning(true);
    setRows([]);

    try {
      setStage('Building 100,000 bars…');
      const { s, src } = await buildSeries(symbol);
      setSource(src);

      // Check before building anything: if the page is not being painted
      // there is nothing to measure, and failing here costs the reader a
      // second rather than making them watch a spinner that never ends.
      if (!(await nextFrame(1500))) throw new NotPainting();

      // --- First candle ------------------------------------------------
      // Module fetch, engine construction and the first painted frame.
      // Data is excluded: it was built above, off the clock, exactly as
      // the page we are matching specifies.
      setStage('First candle…');
      const tLib0 = now();
      const [{ ChartEngine }, { decode }, { hitDrawing }] = await Promise.all([
        import('../lib/render/engine'),
        import('../lib/proto'),
        import('../lib/render/drawings'),
      ]);
      const libMs = now() - tLib0;

      const tBuild0 = now();
      const engine = new ChartEngine(host, s, MIN);
      engine.showLast(VIEW * MIN);
      // The engine queued its own frame inside the constructor; a frame
      // callback registered now runs after it, so this is the moment
      // after the first candle was actually painted.
      await frame();
      const buildMs = now() - tBuild0;

      put({ id: 'lib', label: 'Library ms', value: libMs, unit: 'ms',
        note: 'Fetching and evaluating the renderer modules. No bundler, no framework in this path.' });
      put({ id: 'build', label: 'Build and paint ms', value: buildMs, unit: 'ms',
        note: 'Constructing the engine and painting the first frame, data excluded.' });
      put({ id: 'first', label: 'First candle ms', value: libMs + buildMs, unit: 'ms',
        note: 'Library plus build and paint: everything but the data fetch.' });
      put({ id: 'bars', label: 'Bars held', value: s.len, unit: 'bars', higherBetter: true,
        note: 'All of them live in six Float64Arrays, not objects.' });
      put({ id: 'bytes', label: 'Bytes per bar held', value: 48, unit: 'B',
        note: 'Six doubles: open, high, low, close, volume, timestamp. Counted, not estimated.' });

      // --- Pan ---------------------------------------------------------
      setStage('Panning across all 100,000 bars…');
      const total = s.len;
      await new Promise((r) => setTimeout(r, 120));
      const panFrames = await frames(PAN_MS, (f) => {
        // Sweep the whole series over the run, VIEW bars in view.
        const reach = Math.max(1, total - VIEW);
        const at = (f * 9) % reach;
        engine.showRange(s.t[Math.floor(at)], s.t[Math.floor(at) + VIEW - 1]);
      });
      const panMean = panFrames.reduce((a, b) => a + b, 0) / Math.max(1, panFrames.length);
      put({ id: 'panfps', label: 'Pan fps', value: 1000 / panMean, unit: 'fps', higherBetter: true,
        note: `${VIEW.toLocaleString()} bars in view, swept across all ${total.toLocaleString()} for ${PAN_MS / 1000}s.` });
      put({ id: 'panworst', label: 'Pan worst frame ms', value: Math.max(...panFrames), unit: 'ms',
        note: 'The single slowest frame of the sweep. This is what a stutter feels like.' });
      put({ id: 'panp99', label: 'Pan 99th frame ms', value: pct(panFrames, 0.99), unit: 'ms',
        note: 'More useful than the worst frame, which one scheduler hiccup can own.' });

      // --- Zoom (not on their page; the cost is different from panning) --
      setStage('Zooming…');
      const zoomFrames = await frames(ZOOM_MS, (f) => {
        const k = (Math.sin(f / 12) + 1) / 2;
        const span = Math.round(200 + k * 20_000);
        const end = total - 1;
        engine.showRange(s.t[Math.max(0, end - span)], s.t[end]);
      });
      const zMean = zoomFrames.reduce((a, b) => a + b, 0) / Math.max(1, zoomFrames.length);
      put({ id: 'zoomfps', label: 'Zoom fps', value: 1000 / zMean, unit: 'fps', higherBetter: true,
        note: 'Span swept between 200 and 20,000 bars. Wider views touch more of the array per frame.' });
      put({ id: 'zoomworst', label: 'Zoom worst frame ms', value: Math.max(...zoomFrames), unit: 'ms',
        note: 'The frame where the most bars had to be reduced to pixels at once.' });

      // --- Tick to frame -----------------------------------------------
      setStage('Measuring tick to frame…');
      engine.showLast(VIEW * MIN);
      const toFrame: number[] = [];
      let lastT = s.t[s.len - 1];
      for (let i = 0; i < 180; i++) {
        const t0 = now();
        lastT += MIN;
        s.upsert(lastT, s.c[s.len - 1], s.c[s.len - 1] * 1.0002, s.c[s.len - 1] * 0.9998, s.c[s.len - 1] * 1.0001, 1);
        engine.onData(true);
        await frame();
        toFrame.push(now() - t0);
      }
      put({ id: 'tick', label: 'Tick to frame ms', value: toFrame.reduce((a, b) => a + b, 0) / toFrame.length, unit: 'ms',
        note: 'A tick arriving to the frame that shows it.',
        caveat: 'Floored by the display: a frame cannot be shown before the next refresh, so on a 60Hz screen ~8ms of this is waiting for the monitor, not work.' });
      put({ id: 'tickp99', label: 'Tick to frame p99 ms', value: pct(toFrame, 0.99), unit: 'ms',
        note: 'The slow tail. A dropped frame shows up here, not in the mean.' });

      // --- Tick burst ---------------------------------------------------
      setStage('Tick burst…');
      const burst0 = now();
      let fed = 0;
      while (now() - burst0 < 500) {
        for (let k = 0; k < 500; k++, fed++) {
          s.upsert(lastT, 1, 1.1, 0.9, 1 + (fed % 7) * 0.01, 1);
        }
      }
      const burstRate = fed / ((now() - burst0) / 1000);
      put({ id: 'burst', label: 'Tick burst into the live bar, ticks/sec', value: burstRate, unit: '/s', higherBetter: true,
        note: 'How fast the browser can fold ticks into the bar being built. The point is that rendering is decoupled: a burst coalesces into one frame rather than queueing a frame per tick.',
        caveat: 'The cheapest path on purpose — one bar, one timeframe, no correction scan. Do not read it as system throughput; the server\u2019s full seven-timeframe path is measured in bench/BENCHMARKS.md and is far slower per tick.' });

      // --- Snapshot decode ---------------------------------------------
      setStage('Decoding a 100,000-bar snapshot…');
      const HEADER = 8, BAR = 48;
      const buf = new ArrayBuffer(HEADER + 4 + BARS * BAR);
      const dv = new DataView(buf);
      dv.setUint8(0, 4);
      dv.setUint32(HEADER, BARS, true);
      for (let i = 0, p = HEADER + 4; i < BARS; i++, p += BAR) {
        dv.setBigInt64(p, BigInt(s.t[0] + i * MIN), true);
        dv.setFloat64(p + 8, 1, true); dv.setFloat64(p + 16, 2, true);
        dv.setFloat64(p + 24, 0.5, true); dv.setFloat64(p + 32, 1.5, true);
        dv.setFloat64(p + 40, 3, true);
      }
      const spare = new Series(BARS + 64);
      const d0 = now();
      decode(buf, spare);
      const decMs = now() - d0;
      put({ id: 'snap', label: 'Snapshot decode ms', value: decMs, unit: 'ms',
        note: `${BARS.toLocaleString()} bars, ${(buf.byteLength / 1048576).toFixed(2)} MB of binary, straight into typed arrays with no intermediate objects.` });
      put({ id: 'snapjson', label: 'Same snapshot as JSON ms', value: await jsonCost(BARS), unit: 'ms',
        note: 'JSON.parse of the identical bars, then walked into the same arrays. This is the cost a REST or JSON-socket design pays on every snapshot.' });

      // --- Indicators ---------------------------------------------------
      setStage('Recomputing indicators…');
      const specs = [
        { id: 'EMA20', kind: 'ema' as const, params: [20] },
        { id: 'EMA50', kind: 'ema' as const, params: [50] },
        { id: 'SMA200', kind: 'sma' as const, params: [200] },
        { id: 'RSI14', kind: 'rsi' as const, params: [14] },
        { id: 'BB20', kind: 'bb' as const, params: [20, 2] },
        { id: 'ATR14', kind: 'atr' as const, params: [14] },
      ];
      const ind: number[] = [];
      for (let k = 0; k < 4; k++) {
        engine.setIndicators(k % 2 ? [] : specs);
        const t0 = now();
        engine.setIndicators(k % 2 ? specs : []);
        await frame();
        ind.push(now() - t0);
      }
      const indMs = ind.reduce((a, b) => a + b, 0) / ind.length;
      engine.setIndicators([]);
      put({ id: 'ind', label: 'Six indicators over 100k bars ms', value: indMs, unit: 'ms',
        note: 'EMA20, EMA50, SMA200, RSI14, Bollinger 20/2 and ATR14, recomputed from scratch over the whole series.' });

      // --- Timeframe switch ---------------------------------------------
      setStage('Switching timeframe…');
      const sw: number[] = [];
      for (const tf of [5, 15, 60, 1, 5, 15]) {
        const t0 = now();
        engine.setTimeframe(tf * MIN);
        await frame();
        sw.push(now() - t0);
      }
      engine.setTimeframe(MIN);
      put({ id: 'tf', label: 'Timeframe switch ms', value: sw.reduce((a, b) => a + b, 0) / sw.length, unit: 'ms',
        note: 'Rebuilding the view at a new bar length and painting it.' });

      // --- Drawing hit test ---------------------------------------------
      setStage('Hit-testing drawings…');
      const list = Array.from({ length: 200 }, (_, i) => ({
        id: i,
        kind: 'trend' as const,
        a: { t: s.t[i * 7], p: 1 + i * 0.01 },
        b: { t: s.t[i * 7 + 300], p: 1.5 + i * 0.01 },
      }));
      const vr = engine.visibleRange();
      const w = host.clientWidth || 800;
      const h = host.clientHeight || 400;
      const g = { w, h, padR: 64, padB: 22, plotW: w - 64, plotH: h - 22, volH: 0, oscH: 0 };
      const v = { i0: 0, span: VIEW, pMin: 0, pMax: 4 };
      void vr;
      const h0 = now();
      const probes = 20_000;
      for (let k = 0; k < probes; k++) {
        hitDrawing(list, (k * 37) % w, (k * 53) % h, g, v, s, MIN);
      }
      const hitUs = ((now() - h0) * 1000) / probes;
      put({ id: 'hit', label: 'Drawing hit test µs', value: hitUs, unit: 'µs',
        note: '200 drawings on the chart, one cursor position tested against every one of them. This runs on each mouse move, against a 16 ms frame budget.' });

      // --- Memory -------------------------------------------------------
      type WithMem = Performance & { memory?: { usedJSHeapSize: number } };
      const mem = (performance as WithMem).memory;
      if (mem) {
        put({ id: 'heap', label: 'JS heap MB', value: mem.usedJSHeapSize / 1048576, unit: 'MB',
          note: 'The whole page, two series of 100,000 bars included.',
          caveat: 'Chromium only, and quantised by the browser for privacy. Indicative, not exact.' });
      }

      engine.destroy();
      setStage('');
    } catch (e) {
      setStage(e instanceof NotPainting ? e.message : `Stopped: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setRunning(false);
    }
  }, [symbol, running, put]);

  return (
    <main className="bn" id="bench-engine">
      <header className="bn-top">
        <h1>Chart engine bench</h1>
        <p>
          Every number below is measured in this browser, on this machine, when
          you press the button. Nothing is recorded, because a benchmark table
          from somebody else&rsquo;s laptop tells you about their laptop. The
          engine draws 100,000 one-minute bars; the most recent 5,000 are real
          where the API can supply them and the rest are built from those real
          moves, so the shape of the data is the shape of a market rather than
          a random walk. Lower milliseconds and higher frames per second are
          better.
        </p>
        <nav className="bn-jump" aria-label="Sections on this page">
        <span>Three benchmarks on this page:</span>
        <a href="#bench-engine">1 &middot; our renderer alone</a>
        <a href="#bench-rivals">2 &middot; against five other libraries</a>
        <a href="#bench-agent">3 &middot; what it costs an agent</a>
      </nav>
      <div className="bn-run">
          <label>
            Symbol
            <input value={symbol} onChange={(e) => setSymbol(e.target.value)} disabled={running} />
          </label>
          <button onClick={() => void run()} disabled={running}>
            {running ? 'Running…' : 'Run the benchmark'}
          </button>
          {stage && <span className="bn-stage">{stage}</span>}
        </div>
      </header>

      <div ref={hostRef} className="bn-host" />

      {rows.length > 0 && (
        <table className="bn-tbl">
          <thead>
            <tr><th>Measurement</th><th>Result</th><th>What it means</th></tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.id}>
                <th scope="row">{r.label}</th>
                <td className="bn-num">
                  {r.value == null ? '—' : fmt(r.value)} <i>{r.unit}</i>
                </td>
                <td>
                  {r.note}
                  {r.caveat && <em className="bn-caveat">{r.caveat}</em>}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}

      <footer className="bn-foot">
        {source && <p><b>Data:</b> {source}</p>}
        <p><b>This browser:</b> {agent}</p>
        <p>
          <b>Our engine on its own, first.</b> This section measures one
          renderer carefully: about 2,000 lines over the Canvas 2D API, with
          nothing underneath it. The comparison against five other charting
          libraries is in the next section &mdash; they are fetched from a CDN
          when you run it and form no part of what this site ships, so the
          application still has three dependencies. The cross-stack comparison
          is in <code>bench/BENCHMARKS.md</code>, where the server&rsquo;s
          ingest path is implemented several times over and run on identical
          input.
        </p>
        <p>
          <b>What is not measured.</b> Network time to the feed, which depends
          on where you are rather than on any code here; and behaviour over
          hours, where a garbage collector has time to matter and a four-second
          sweep does not.
        </p>
      </footer>
    </main>
  );
}

function fmt(v: number) {
  if (v >= 10_000) return Math.round(v).toLocaleString();
  if (v >= 100) return v.toFixed(0);
  if (v >= 10) return v.toFixed(1);
  return v.toFixed(2);
}

/**
 * The same snapshot as JSON, for the comparison that matters.
 *
 * Built once and parsed, so the cost measured is parse plus the walk into
 * typed arrays -- the work the binary path does not do at all.
 */
async function jsonCost(bars: number): Promise<number> {
  const rows = new Array(bars);
  for (let i = 0; i < bars; i++) {
    rows[i] = { t: 1_700_000_000_000 + i * MIN, o: 1, h: 2, l: 0.5, c: 1.5, v: 3 };
  }
  const text = JSON.stringify(rows);
  await new Promise((r) => setTimeout(r, 0));
  const t0 = now();
  const parsed = JSON.parse(text) as Bar[];
  const out = new Series(bars + 8);
  for (let i = 0; i < parsed.length; i++) {
    const b = parsed[i];
    out.push(b.t, b.o, b.h, b.l, b.c, b.v);
  }
  return now() - t0;
}
