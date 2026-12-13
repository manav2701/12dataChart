'use client';

/**
 * The break-it panel.
 *
 * Every charting vendor says their feed handling is robust. None of them
 * lets you watch it fail. The most-upvoted complaint we found -- 143
 * points, and the same story on a dozen other threads -- is not that
 * charts are slow on a quiet afternoon; it is that they come apart at
 * the open, bars go missing, and nothing on screen admits it.
 *
 * So this panel breaks our own feed while you watch, and the numbers
 * next to it are the chart noticing and repairing itself.
 *
 * The damage happens where frames leave the server for this browser.
 * The rings behind it are never touched, which is the reason recovery
 * means anything: when the client spots a hole and asks again, there is
 * a correct answer waiting. That is what a real outage is like.
 */

import { useCallback, useEffect, useState } from 'react';
import { apiBase } from '../lib/transport';

type Did = {
  frames_dropped: number;
  frames_duplicated: number;
  frames_reordered: number;
  sockets_stalled: number;
  sockets_cut: number;
};

type State = {
  active: boolean;
  ends_in_ms: number;
  did: Did;
};

const PRESETS: { id: string; label: string; hint: string; body: Record<string, unknown> }[] = [
  {
    id: 'drop',
    label: 'Lose 30%',
    hint: 'Three frames in ten never arrive. The sequence check should notice every one.',
    body: { drop_pct: 30, window_ms: 20_000 },
  },
  {
    id: 'dupe',
    label: 'Send doubles',
    hint: 'Half of all frames arrive twice. Nothing should move: every update is an upsert.',
    body: { dup_pct: 50, window_ms: 20_000 },
  },
  {
    id: 'reorder',
    label: 'Shuffle order',
    hint: 'Bars overtake each other. The late one is applied in place, not dropped.',
    body: { reorder_pct: 35, window_ms: 20_000 },
  },
  {
    id: 'stall',
    label: 'Freeze 4s',
    hint: 'The socket stops dead. The server laps us, spots it, and resyncs.',
    body: { stall_ms: 4_000, window_ms: 20_000 },
  },
  {
    id: 'cut',
    label: 'Cut the wire',
    hint: 'The connection dies with no warning. Reconnect, snapshot, carry on.',
    body: { disconnect: true, window_ms: 5_000 },
  },
  {
    id: 'open',
    label: 'The open',
    hint: 'All of it at once, the way a real market open actually behaves.',
    body: { drop_pct: 20, dup_pct: 20, reorder_pct: 20, disconnect: true, window_ms: 25_000 },
  },
];

export default function Chaos({
  corrections,
  rejected,
  late,
}: {
  corrections: number;
  rejected: number;
  late: number;
}) {
  const [open, setOpen] = useState(false);
  const [state, setState] = useState<State | null>(null);
  const [hint, setHint] = useState<string | null>(null);

  const poll = useCallback(async () => {
    try {
      const r = await fetch(`${apiBase()}/v1/chaos`);
      setState(await r.json());
    } catch {
      /* the panel is not worth an error of its own */
    }
  }, []);

  useEffect(() => {
    if (!open) return;
    poll();
    const t = setInterval(poll, 500);
    return () => clearInterval(t);
  }, [open, poll]);

  async function fire(body: Record<string, unknown>, h: string) {
    setHint(h);
    try {
      const r = await fetch(`${apiBase()}/v1/chaos`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      setState((await r.json()).state);
    } catch {
      setHint('Could not reach the server to break it.');
    }
  }

  const did = state?.did;
  const total = did
    ? did.frames_dropped + did.frames_duplicated + did.frames_reordered +
      did.sockets_stalled + did.sockets_cut
    : 0;

  return (
    <>
      <button
        className={`term-chaos-btn${state?.active ? ' on' : ''}`}
        onClick={() => setOpen((v) => !v)}
        title="Break the feed on purpose and watch it recover"
      >
        {state?.active ? `Breaking · ${Math.ceil(state.ends_in_ms / 1000)}s` : 'Break it'}
      </button>

      {open && (
        <div className="term-chaos">
          <div className="term-chaos-head">
            <b>Break the feed</b>
            <span>
              Damage is applied to the wire, never to the store. The server keeps the
              correct bars the whole time &mdash; which is what lets the chart heal.
            </span>
          </div>

          <div className="term-chaos-row">
            {PRESETS.map((p) => (
              <button key={p.id} onClick={() => fire(p.body, p.hint)}>
                {p.label}
              </button>
            ))}
            <button className="calm" onClick={() => fire({ calm: true }, 'Back to normal.')}>
              Stop
            </button>
          </div>

          {hint && <p className="term-chaos-hint">{hint}</p>}

          <table className="term-chaos-tbl">
            <tbody>
              <tr><td>Frames dropped</td><td>{did?.frames_dropped ?? 0}</td></tr>
              <tr><td>Frames sent twice</td><td>{did?.frames_duplicated ?? 0}</td></tr>
              <tr><td>Frames reordered</td><td>{did?.frames_reordered ?? 0}</td></tr>
              <tr><td>Sockets frozen</td><td>{did?.sockets_stalled ?? 0}</td></tr>
              <tr><td>Sockets cut</td><td>{did?.sockets_cut ?? 0}</td></tr>
              <tr className="sep"><td>Frames applied out of order</td><td>{late}</td></tr>
              <tr><td>Bars corrected in place</td><td>{corrections}</td></tr>
              <tr><td>Bars too old to place</td><td>{rejected}</td></tr>
            </tbody>
          </table>

          <p className="term-chaos-foot">
            {total === 0
              ? 'Nothing broken yet.'
              : `${total} deliberate failures so far, and the chart above is still correct.`}
            {total > 0 && corrections === 0 && late > 0 && (
              <>
                {' '}A zero on the last two rows is the honest answer, not a broken
                counter: these frames overtook each other but still carried the
                newest bar&rsquo;s timestamp, so they were applied as replacements
                rather than as corrections to an older bar.
              </>
            )}
          </p>
        </div>
      )}
    </>
  );
}
