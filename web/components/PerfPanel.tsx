'use client';

import { useEffect, useState } from 'react';
import { apiBase } from '../lib/transport';
import { Stats } from '../lib/render/engine';

interface Lat {
  name: string;
  unit: string;
  n: number;
  mean: number;
  p50: number;
  p90: number;
  p99: number;
  max: number;
}

interface Snapshot {
  uptime_s: number;
  latency: Lat[];
  counters: Record<string, number>;
  note: string;
}

/** What each measured path actually is, in words rather than a metric name. */
const EXPLAIN: Record<string, string> = {
  tick_to_wire: 'Feed tick to the frame leaving for every browser: parse, update seven timeframes, encode.',
  aggregate: 'The aggregation alone — one tick folded into 1s, 5s, 1min, 5min, 15min, 1h and 1day bars.',
  http: 'Whole API requests, streams excluded. A held-open SSE connection is not a slow request.',
  state: 'Trend, volatility, RSI, regime, support and resistance, and the narrative, over 500 bars.',
  forecast: '4,000 simulated paths, quantile bands, density grid and conditioning.',
  chat: 'A chat turn end to end. Keyword matches are microseconds; anything reaching the model is a network round trip.',
};

const LABEL: Record<string, string> = {
  tick_to_wire: 'Tick → wire',
  aggregate: 'Aggregate',
  http: 'API request',
  state: 'Market state',
  forecast: 'Forecast',
  chat: 'Chat turn',
};

/**
 * The numbers, live, from the running server.
 *
 * On screen during the demo rather than in a slide, because a latency
 * claim someone can watch move is worth more than one they have to take
 * on faith — and because anything measured only once is measured wrong.
 */
export default function PerfPanel({ stats }: { stats: Stats }) {
  const [snap, setSnap] = useState<Snapshot | null>(null);
  const [err, setErr] = useState(false);

  useEffect(() => {
    let stop = false;
    const tick = () =>
      fetch(`${apiBase()}/v1/metrics`)
        .then((r) => (r.ok ? r.json() : null))
        .then((j) => {
          if (stop) return;
          setSnap(j);
          setErr(!j);
        })
        .catch(() => !stop && setErr(true));
    tick();
    const iv = setInterval(tick, 1000);
    return () => {
      stop = true;
      clearInterval(iv);
    };
  }, []);

  return (
    <>
      <div className="rail-sub">IN THIS BROWSER</div>
      <div className="grid">
        <Cell label="Frame" value={`${stats.drawMs} ms`} sub={`${stats.fps} fps`} />
        <Cell label="On screen" value={stats.visible.toLocaleString()} sub="bars drawn" />
        <Cell label="Loaded" value={fmtN(stats.bars)} sub="bars in memory" />
        <Cell
          label="Budget"
          value={`${Math.round((stats.drawMs / 16.67) * 100)}%`}
          sub="of a 60fps frame"
          tone={stats.drawMs < 8 ? 'good' : stats.drawMs < 14 ? undefined : 'bad'}
        />
      </div>

      <div className="rail-sub">ON THE SERVER</div>
      {err && <p className="muted">No metrics endpoint answering.</p>}
      {!snap && !err && <p className="muted">Reading…</p>}

      {snap && (
        <>
          <table className="lat">
            <thead>
              <tr>
                <th></th>
                <th>p50</th>
                <th>p99</th>
                <th>n</th>
              </tr>
            </thead>
            <tbody>
              {snap.latency.map((l) => (
                <tr key={l.name} title={EXPLAIN[l.name] ?? ''}>
                  <td>{LABEL[l.name] ?? l.name}</td>
                  <td className={l.n ? 'num' : 'num dim'}>{l.n ? us(l.p50) : '—'}</td>
                  <td className={l.n ? 'num' : 'num dim'}>{l.n ? us(l.p99) : '—'}</td>
                  <td className="num dim">{fmtN(l.n)}</td>
                </tr>
              ))}
            </tbody>
          </table>

          <div className="rail-sub">THROUGHPUT</div>
          <div className="grid">
            <Cell
              label="Ticks"
              value={fmtN(snap.counters.ticks)}
              sub={`${snap.counters.ticks_per_sec?.toFixed(1)}/sec`}
            />
            <Cell label="Bars closed" value={fmtN(snap.counters.bars_closed)} />
            <Cell
              label="Frames out"
              value={fmtN(snap.counters.ws_frames)}
              sub={`${snap.counters.ws_mib?.toFixed(1)} MiB`}
            />
            <Cell label="API calls" value={fmtN(snap.counters.http_requests)} />
          </div>

          {(snap.counters.chat_parser > 0 || snap.counters.chat_model > 0) && (
            <p className="muted">
              {snap.counters.chat_parser} of{' '}
              {snap.counters.chat_parser + snap.counters.chat_model} chat turns were answered
              by keyword matching, with no model call.
            </p>
          )}

          <p className="muted small">
            Up {dur(snap.uptime_s)}. {snap.note}
          </p>
        </>
      )}
    </>
  );
}

/** Microseconds, shown in whatever unit a person can read at a glance. */
function us(v: number) {
  if (v < 1) return '<1µs';
  if (v < 1000) return `${Math.round(v)}µs`;
  if (v < 100_000) return `${(v / 1000).toFixed(v < 10_000 ? 2 : 1)}ms`;
  return `${(v / 1_000_000).toFixed(2)}s`;
}

function fmtN(v: number | undefined) {
  if (!v) return '0';
  if (v < 10_000) return v.toLocaleString();
  if (v < 1_000_000) return `${(v / 1000).toFixed(1)}k`;
  return `${(v / 1_000_000).toFixed(2)}M`;
}

function dur(s: number) {
  if (s < 90) return `${Math.round(s)}s`;
  if (s < 5400) return `${Math.round(s / 60)} min`;
  return `${(s / 3600).toFixed(1)} h`;
}

function Cell({
  label, value, sub, tone,
}: {
  label: string;
  value: string;
  sub?: string;
  tone?: 'good' | 'bad';
}) {
  return (
    <div className="cell">
      <span>{label}</span>
      <strong
        style={
          tone === 'good'
            ? { color: 'var(--up)' }
            : tone === 'bad'
              ? { color: 'var(--down)' }
              : undefined
        }
      >
        {value}
      </strong>
      {sub && <em>{sub}</em>}
    </div>
  );
}
