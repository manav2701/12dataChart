'use client';

/**
 * Six engines, the same hundred thousand bars, one at a time.
 *
 * The rivals are fetched from a CDN when you press Run and are not part
 * of anything this site ships -- see lib/bench/rivals.ts for how that is
 * kept true. Candle engines and line engines are scored in separate
 * groups, with our renderer appearing in both, because comparing our
 * candles against someone's line would measure the shape and not the
 * library.
 */

import { useCallback, useRef, useState } from 'react';
import { Series } from '../lib/series';
import { ChartEngine } from '../lib/render/engine';
import { RIVALS, type Bars, type Handle, type Kind } from '../lib/bench/rivals';

const BARS = 100_000;
const VIEW = 2_000;
const PAN_MS = 3_000;
/** A library that cannot draw this in twenty seconds has answered. */
const BUILD_LIMIT = 20_000;

type Result = {
  id: string;
  label: string;
  kind: Kind;
  note: string;
  libMs: number | null;
  buildMs: number | null;
  panFps: number | null;
  worstMs: number | null;
  heapMb: number | null;
  failed?: string;
};

const now = () => performance.now();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function raf(): Promise<void> {
  return new Promise((r) => requestAnimationFrame(() => r()));
}

/** Two frames: one to schedule the paint, one to be sure it happened. */
async function painted() {
  await raf();
  await raf();
}

function heap(): number | null {
  const m = (performance as unknown as { memory?: { usedJSHeapSize: number } }).memory;
  return m ? m.usedJSHeapSize / 1_048_576 : null;
}

/** A deterministic walk, so every engine draws identical bars. */
function makeBars(n: number): Bars {
  const t = new Float64Array(n);
  const o = new Float64Array(n);
  const h = new Float64Array(n);
  const l = new Float64Array(n);
  const c = new Float64Array(n);
  let seed = 0x2545f491;
  const rnd = () => {
    seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5;
    return ((seed >>> 0) / 4294967296);
  };
  const start = Date.UTC(2024, 0, 1);
  let price = 45_000;
  for (let i = 0; i < n; i++) {
    const open = price;
    const drift = (rnd() - 0.5) * 60;
    const close = Math.max(1, open + drift);
    t[i] = start + i * 60_000;
    o[i] = open;
    c[i] = close;
    h[i] = Math.max(open, close) + rnd() * 20;
    l[i] = Math.min(open, close) - rnd() * 20;
    price = close;
  }
  return { t, o, h, l, c, len: n };
}

/**
 * Drive `step` for `ms` and report the frame intervals.
 *
 * Rejects if the page stops being painted. A pane that is covered does
 * not merely animate slowly -- `requestAnimationFrame` never fires at
 * all -- and frame figures from a run that quietly stopped would be
 * worse than no figures.
 */
function sweep(ms: number, step: (f: number) => void): Promise<number[]> {
  return new Promise((done, fail) => {
    const gaps: number[] = [];
    const t0 = now();
    let last = t0;
    let n = 0;
    let guard = window.setTimeout(() => fail(new Error('not painting')), 4000);
    const tick = () => {
      clearTimeout(guard);
      const t = now();
      gaps.push(t - last);
      last = t;
      if (t - t0 >= ms) return done(gaps.slice(1));
      step(n++);
      guard = window.setTimeout(() => fail(new Error('not painting')), 4000);
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });
}

const worst = (a: number[]) => (a.length ? Math.max(...a) : 0);
const fps = (a: number[]) =>
  a.length ? 1000 / (a.reduce((x, y) => x + y, 0) / a.length) : 0;

export default function Rivals() {
  const host = useRef<HTMLDivElement>(null);
  const [rows, setRows] = useState<Result[]>([]);
  const [busy, setBusy] = useState(false);
  const [doing, setDoing] = useState('');
  const [err, setErr] = useState<string | null>(null);

  const run = useCallback(async () => {
    if (!host.current) return;
    setBusy(true);
    setErr(null);
    setRows([]);
    const bars = makeBars(BARS);
    const out: Result[] = [];

    const push = (r: Result) => {
      out.push(r);
      setRows([...out]);
    };

    // --- ours, in both groups ------------------------------------
    for (const kind of ['candles', 'line'] as Kind[]) {
      setDoing(`Horizon (${kind})`);
      await sleep(120);
      const box = fresh(host.current);
      try {
        const before = heap();
        const t0 = now();
        const s = new Series(BARS + 16);
        for (let i = 0; i < bars.len; i++)
          s.push(bars.t[i], bars.o[i], bars.h[i], bars.l[i], bars.c[i], 0);
        const eng = new ChartEngine(box, s, 60_000);
        if (kind === 'line') eng.setChartType('line');
        eng.showLast(VIEW * 60_000);
        await painted();
        const buildMs = now() - t0;
        const after = heap();

        const gaps = await sweep(PAN_MS, (f) => {
          const i0 = (f * 97) % Math.max(1, BARS - VIEW);
          eng.showRange(bars.t[i0], bars.t[Math.min(BARS - 1, i0 + VIEW)]);
        });
        push({
          id: `horizon-${kind}`,
          label: 'Horizon (ours)',
          kind,
          note: 'Parallel typed arrays, canvas 2D, per-pixel-column aggregation.',
          libMs: 0,
          buildMs,
          panFps: fps(gaps),
          worstMs: worst(gaps),
          heapMb: before !== null && after !== null ? after - before : null,
        });
        eng.destroy();
      } catch (e) {
        push({
          id: `horizon-${kind}`, label: 'Horizon (ours)', kind,
          note: 'Parallel typed arrays, canvas 2D.',
          libMs: 0, buildMs: null, panFps: null, worstMs: null, heapMb: null,
          failed: String((e as Error).message ?? e),
        });
      }
    }

    // --- the rivals ------------------------------------------------
    for (const r of RIVALS) {
      setDoing(r.label);
      await sleep(120);
      const box = fresh(host.current);
      let handle: Handle | null = null;
      try {
        const l0 = now();
        const mod = await r.load();
        const libMs = now() - l0;

        const before = heap();
        const t0 = now();
        handle = await Promise.race([
          r.build(box, bars, mod),
          sleep(BUILD_LIMIT).then(() => {
            throw new Error(`gave up after ${BUILD_LIMIT / 1000}s`);
          }),
        ]) as Handle;
        await painted();
        const buildMs = now() - t0;
        const after = heap();

        let panFps: number | null = null;
        let worstMs: number | null = null;
        try {
          const gaps = await sweep(PAN_MS, (f) => {
            const i0 = (f * 97) % Math.max(1, BARS - VIEW);
            handle!.pan(i0, i0 + VIEW);
          });
          panFps = fps(gaps);
          worstMs = worst(gaps);
        } catch {
          /* leave the frame figures empty rather than guess */
        }

        push({
          id: r.id, label: r.label, kind: r.kind, note: r.note,
          libMs, buildMs, panFps, worstMs,
          heapMb: before !== null && after !== null ? after - before : null,
        });
      } catch (e) {
        push({
          id: r.id, label: r.label, kind: r.kind, note: r.note,
          libMs: null, buildMs: null, panFps: null, worstMs: null, heapMb: null,
          failed: String((e as Error).message ?? e),
        });
      } finally {
        try { handle?.destroy(); } catch { /* a dead library cannot clean up */ }
      }
    }

    fresh(host.current);
    setDoing('');
    setBusy(false);
  }, []);

  const groups: { kind: Kind; title: string; blurb: string }[] = [
    {
      kind: 'candles',
      title: 'Candlestick engines',
      blurb: 'Libraries with a real OHLC primitive, drawing 100,000 candles.',
    },
    {
      kind: 'line',
      title: 'Line engines',
      blurb:
        'Libraries with no candle primitive, drawing 100,000 closes. Ours runs as a line here too, so the comparison is of the library and not of the shape.',
    },
  ];

  return (
    <section className="rv">
      <h2>Against the other libraries</h2>
      <p className="rv-lead">
        Six engines, the same 100,000 one-minute bars, one at a time so they
        are not sharing the processor. The five rivals are fetched from a CDN
        when you press Run and form no part of what this site ships — the
        application still has exactly three dependencies. Lower milliseconds
        and higher frames per second are better.
      </p>

      <div className="rv-actions">
        <button onClick={run} disabled={busy}>
          {busy ? `Running — ${doing}…` : 'Run all 6 engines'}
        </button>
        {busy && <span className="rv-warn">Keep this pane in front, or frames stop.</span>}
      </div>

      {err && <p className="rv-err">{err}</p>}

      {groups.map((g) => {
        const mine = rows.filter((r) => r.kind === g.kind);
        if (!rows.length) return null;
        return (
          <div key={g.kind} className="rv-group">
            <h3>{g.title}</h3>
            <p className="rv-blurb">{g.blurb}</p>
            <table className="rv-tbl">
              <thead>
                <tr>
                  <th>Engine</th>
                  <th>Library ms</th>
                  <th>Build and paint ms</th>
                  <th>Pan fps</th>
                  <th>Worst frame ms</th>
                  <th>Heap MB</th>
                </tr>
              </thead>
              <tbody>
                {mine.map((r) => (
                  <tr key={r.id} className={r.id.startsWith('horizon') ? 'ours' : ''}>
                    <td>
                      <b>{r.label}</b>
                      <em>{r.note}</em>
                    </td>
                    {r.failed ? (
                      <td colSpan={5} className="rv-fail">{r.failed}</td>
                    ) : (
                      <>
                        <td>{num(r.libMs, 0)}</td>
                        <td>{num(r.buildMs, 0)}</td>
                        <td>{num(r.panFps, 0)}</td>
                        <td>{num(r.worstMs, 1)}</td>
                        {/* A negative delta means the collector ran during
                            the build and freed more than this engine
                            allocated. It is not a measurement of anything,
                            so it is not shown as one. */}
                        <td>
                          {r.heapMb !== null && r.heapMb < 0
                            ? <span className="rv-na" title="the collector ran mid-measurement">&mdash;</span>
                            : num(r.heapMb, 1)}
                        </td>
                      </>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        );
      })}

      <div ref={host} className="rv-stage" />

      <p className="rv-foot">
        <b>Library ms</b> is download and parse, and it is the one column that
        flatters us unfairly — our renderer is already on the page, so it is
        reported separately and never added to the total.{' '}
        <b>Build and paint</b> is turning 100,000 bars into a first painted
        frame, including any reshaping a library&rsquo;s API demands: the
        object-per-point libraries are charged for building those objects,
        because their shape requires it and ours does not.{' '}
        <b>Pan</b> moves a 2,000-bar window across the whole history for three
        seconds. <b>Heap</b> is the change in used JavaScript heap across the
        build, and only Chromium reports it &mdash; read that column loosely.
        The figure is quantised and the collector can run mid-measurement, so
        a 0.0 means &ldquo;below what the browser will tell us, or already
        reclaimed&rdquo; and not &ldquo;nothing was allocated&rdquo;: our own
        100,000 bars are six Float64Arrays and about 4.8&nbsp;MB. It is worth
        reading for the order of magnitude between engines, not for its
        precision.
      </p>
    </section>
  );
}

function fresh(parent: HTMLDivElement) {
  parent.textContent = '';
  const box = document.createElement('div');
  box.style.cssText = 'position:relative;width:900px;height:420px;';
  parent.append(box);
  return box;
}

function num(v: number | null, dp: number) {
  return v === null ? '—' : v.toLocaleString(undefined, {
    minimumFractionDigits: dp, maximumFractionDigits: dp,
  });
}
