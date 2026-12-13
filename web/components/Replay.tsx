'use client';

/**
 * Synchronised multi-timeframe replay.
 *
 * Three panes, three timeframes, one clock. The coarse panes are not
 * read from the server's stored hourly or quarter-hour bars -- they are
 * rebuilt from the minute series, truncated at the replay instant, so
 * the bar in progress is genuinely in progress. See lib/replay.ts for
 * why that is the only honest way to do it.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { ChartEngine } from '../lib/render/engine';
import { Series } from '../lib/series';
import { ReplayClock, Roller, partialBar } from '../lib/replay';
import { apiBase } from '../lib/transport';
import { applyScheme } from '../lib/theme';
import { CANDLE_SCHEMES } from '../lib/gambit';

const SYMBOLS = ['BTC-USD', 'ETH-USD', 'SOL-USD', 'XRP-USD'];
const MIN = 60_000;
const PANES = [
  { tf: 1 * MIN, label: '1 minute', bars: 90 },
  { tf: 5 * MIN, label: '5 minutes', bars: 70 },
  { tf: 15 * MIN, label: '15 minutes', bars: 60 },
];
const SPEEDS = [1, 4, 15, 60];
/** How much history to replay through. 1,440 minutes is a day. */
const WINDOW = 1_440;

/**
 * The replay clock, on the viewer's wall.
 *
 * It used to read UTC, which meant the number here, the number on the
 * chart axis and the number a person says out loud were three different
 * numbers. One clock, and it is theirs.
 */
function clock(ms: number) {
  return new Date(ms).toLocaleTimeString(undefined, {
    hour: '2-digit', minute: '2-digit', hour12: false,
  });
}

export default function Replay() {
  const hosts = useRef<(HTMLDivElement | null)[]>([]);
  const engines = useRef<ChartEngine[]>([]);
  const rollers = useRef<Roller[]>([]);
  const clockRef = useRef<ReplayClock | null>(null);

  const [symbol, setSymbol] = useState('BTC-USD');
  const [ready, setReady] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [t, setT] = useState(0);
  const [span, setSpan] = useState({ from: 0, to: 1 });
  const [playing, setPlaying] = useState(false);
  const [speed, setSpeed] = useState(4);
  const [partial, setPartial] = useState<ReturnType<typeof partialBar>>(null);

  // Green and red here, not the house rose-and-white. Replay is a
  // study tool: whoever is watching should spend their attention on the
  // move, not on translating the palette.
  useEffect(() => {
    const s = CANDLE_SCHEMES.classic;
    applyScheme(s.up, s.down);
  }, []);

  const teardown = useCallback(() => {
    clockRef.current?.destroy();
    clockRef.current = null;
    for (const e of engines.current) e.destroy();
    engines.current = [];
    rollers.current = [];
  }, []);

  useEffect(() => {
    let dead = false;
    setReady(false);
    setErr(null);
    teardown();

    (async () => {
      try {
        const r = await fetch(
          `${apiBase()}/v1/chart/${symbol}?interval=1min&limit=${WINDOW}`,
        );
        const j = await r.json();
        const rows: { t: number; o: number; h: number; l: number; c: number; v: number }[] =
          j.candles ?? [];
        if (dead) return;
        if (rows.length < 60) {
          setErr('not enough minute history to replay');
          return;
        }

        // One source series, shared by every pane. The panes cannot
        // disagree about the data because there is only one copy of it.
        const src = new Series(rows.length + 16);
        for (const b of rows) src.push(b.t, b.o, b.h, b.l, b.c, b.v);

        // Start a third of the way in, so the coarse panes open with
        // some context instead of a single bar.
        const from = src.t[Math.floor(src.len / 3)];
        const to = src.t[src.len - 1];
        setSpan({ from, to });

        const ck = new ReplayClock(src, from, to, (now) => {
          setT(now);
          const slow = rollers.current[rollers.current.length - 1];
          if (slow) setPartial(partialBar(slow, now));
          // Re-anchor rather than rely on follow-the-right-edge. A
          // coarse pane starts with a handful of bars and ends with
          // dozens, so its span has to grow with the data; a view
          // chosen once at mount leaves the chart staring at empty
          // space to the right of everything it holds.
          engines.current.forEach((e, i) => {
            e.onData(true);
            e.showLast(PANES[i].bars * PANES[i].tf);
          });
        });
        clockRef.current = ck;

        PANES.forEach((p, i) => {
          const roller = ck.add(p.tf);
          rollers.current.push(roller);
          const host = hosts.current[i];
          if (!host) return;
          const eng = new ChartEngine(host, roller.out, p.tf);
          eng.showLast(p.bars * p.tf);
          engines.current.push(eng);
        });

        ck.seek(from);
        setReady(true);
      } catch {
        if (!dead) setErr('could not load history for replay');
      }
    })();

    return () => {
      dead = true;
      teardown();
    };
  }, [symbol, teardown]);

  useEffect(() => {
    if (clockRef.current) clockRef.current.speed = speed;
  }, [speed]);

  function toggle() {
    const ck = clockRef.current;
    if (!ck) return;
    if (ck.playing) {
      ck.pause();
      setPlaying(false);
    } else {
      if (ck.t >= ck.to) ck.seek(ck.from);
      ck.play();
      setPlaying(true);
    }
  }

  const pct = span.to > span.from ? ((t - span.from) / (span.to - span.from)) * 100 : 0;

  return (
    <div className="rp">
      <div className="rp-top">
        <select value={symbol} onChange={(e) => setSymbol(e.target.value)}>
          {SYMBOLS.map((s) => (
            <option key={s} value={s}>{s.replace('-', '/')}</option>
          ))}
        </select>

        <button className="rp-play" onClick={toggle} disabled={!ready}>
          {playing ? '❚❚ Pause' : '▶ Play'}
        </button>

        <button onClick={() => clockRef.current?.step(MIN)} disabled={!ready || playing}>
          Step a minute
        </button>

        <span className="rp-speeds">
          {SPEEDS.map((s) => (
            <button key={s} className={s === speed ? 'on' : ''} onClick={() => setSpeed(s)}>
              {s}×
            </button>
          ))}
        </span>

        <span className="rp-clock">{ready ? clock(t) : '—'}</span>
      </div>

      <input
        className="rp-scrub"
        type="range"
        min={span.from}
        max={span.to}
        value={t}
        step={MIN}
        disabled={!ready}
        onChange={(e) => {
          clockRef.current?.pause();
          setPlaying(false);
          clockRef.current?.seek(Number(e.target.value));
        }}
      />

      <div className="rp-panes">
        {PANES.map((p, i) => (
          <section key={p.tf} className="rp-pane">
            <header>
              <b>{p.label}</b>
              {i === PANES.length - 1 && partial && (
                <span className="rp-partial">
                  Bar in progress · {Math.round(partial.pctComplete)}% ·{' '}
                  {Math.round(partial.remainingMs / MIN)} min to close
                </span>
              )}
            </header>
            <div
              className="rp-host"
              ref={(el) => {
                hosts.current[i] = el;
              }}
            />
          </section>
        ))}
      </div>

      <footer className="rp-foot">
        {err ? (
          <span className="rp-err">{err}</span>
        ) : (
          <>
            <b>No lookahead.</b> The five- and fifteen-minute panes are rebuilt
            from the minute series truncated at the replay instant, not read
            from stored bars of their own. The bar on the right of each pane is
            still being written — its high is only as far as price has actually
            travelled, which is the whole reason to replay rather than scroll.
            {' '}<span className="rp-pct">{pct.toFixed(0)}% through</span>
          </>
        )}
      </footer>
    </div>
  );
}
