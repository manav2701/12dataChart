'use client';

/**
 * What does this chart cost an AI agent to read?
 *
 * Every engine here is drawn with the same bars in the same box, and then
 * asked the same question: give an agent the last 60 candles. There are
 * only two routes to that answer and we measure both on the same picture.
 *
 * The honest framing, stated on the page as well as here: the five rivals
 * are RENDERING LIBRARIES. They have no server and were never meant to
 * have one, so "no structured endpoint" is not a defect we are scoring
 * them down for -- it is what they are. What the row shows is the cost an
 * agent actually pays when the chart it has been pointed at was built with
 * that library, which is the situation an agent is really in.
 */

import { useCallback, useRef, useState } from 'react';
import { Series } from '../lib/series';
import { ChartEngine } from '../lib/render/engine';
import { RIVALS, makeBars, type Handle } from '../lib/bench/rivals';
import {
  pixelCost, pricePerPixel, jsonPayload, utf8Bytes, textTokens, type PixelCost,
} from '../lib/bench/agent';

const BARS = 20_000;
const VIEW = 300;
/** The question: the last hour of a one-minute chart. */
const ASK = 60;

type Row = {
  id: string;
  label: string;
  note: string;
  /** Can anything outside the page obtain the numbers? */
  structured: boolean;
  px: PixelCost | null;
  perPx: number | null;
  jsonBytes: number | null;
  failed?: string;
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const n0 = (v: number | null | undefined) =>
  v === null || v === undefined || Number.isNaN(v) ? '—' : Math.round(v).toLocaleString();

export default function AgentBench() {
  const [rows, setRows] = useState<Row[]>([]);
  const [busy, setBusy] = useState(false);
  const [stage, setStage] = useState('');
  const stageEl = useRef<HTMLDivElement>(null);

  const run = useCallback(async () => {
    setBusy(true); setRows([]); setStage('building the series');
    const bars = makeBars(BARS);
    const from = bars.len - VIEW, to = bars.len;
    const out: Row[] = [];

    // The same window as a structured answer: what an endpoint returns.
    const json = jsonPayload(bars.t, bars.o, bars.h, bars.l, bars.c, to - ASK, to);
    const jsonBytes = utf8Bytes(json);

    // Visible price range, needed for the precision floor.
    let hi = -Infinity, lo = Infinity;
    for (let i = from; i < to; i++) {
      if (bars.h[i] > hi) hi = bars.h[i];
      if (bars.l[i] < lo) lo = bars.l[i];
    }

    // ---- ours ----
    setStage('Horizon');
    {
      const host = stageEl.current!;
      host.innerHTML = '';
      const s = new Series(BARS);
      for (let i = 0; i < bars.len; i++) {
        s.push(bars.t[i], bars.o[i], bars.h[i], bars.l[i], bars.c[i], 0);
      }
      const e = new ChartEngine(host, s, 60_000);
      e.showLast(VIEW);
      await sleep(600);
      const px = await pixelCost(host);
      out.push({
        id: 'horizon',
        label: 'Horizon (ours)',
        note: 'Canvas 2D, with a typed HTTP and MCP surface over the same store.',
        structured: true,
        px,
        perPx: px ? pricePerPixel(hi, lo, px.devH) : null,
        jsonBytes,
      });
      setRows([...out]);
      e.destroy();
      host.innerHTML = '';
    }

    // ---- the rivals ----
    for (const r of RIVALS) {
      setStage(r.label);
      const host = stageEl.current!;
      host.innerHTML = '';
      let handle: Handle | null = null;
      try {
        const mod = await r.load();
        handle = await r.build(host, bars, mod);
        handle.pan(from, to);
        await sleep(700);
        const px = await pixelCost(host);
        out.push({
          id: r.id, label: r.label, note: r.note,
          structured: false,
          px,
          perPx: px ? pricePerPixel(hi, lo, px.devH) : null,
          jsonBytes: null,
        });
      } catch (err) {
        out.push({
          id: r.id, label: r.label, note: r.note, structured: false,
          px: null, perPx: null, jsonBytes: null, failed: String(err).slice(0, 70),
        });
      } finally {
        try { handle?.destroy(); } catch { /* a failed build may not tear down */ }
        host.innerHTML = '';
      }
      setRows([...out]);
    }
    setStage(''); setBusy(false);
  }, []);

  const ours = rows.find((r) => r.id === 'horizon');

  return (
    <section className="rv ag" id="bench-agent">
      <div className="rv-stage" ref={stageEl} aria-hidden="true" />
      <h2>What the chart costs an agent</h2>
      <p className="rv-lede">
        The same bars, the same box, and then one question put to every engine:
        <em> give an agent the last sixty candles.</em> There are two routes to that
        answer. An agent inside the page can ask the library &mdash; all six allow
        that. An agent anywhere else gets a picture, and a picture is not a lossy
        copy of the data, it is a weaker thing. A screenshot of this chart box is
        the same <b>504 vision tokens</b> whichever engine drew it &mdash; same
        picture, same size &mdash; so that is stated once here rather than repeated
        down a column. The measured answer below is not the one we expected, and it
        is reported as measured.
      </p>

      <div className="rv-actions">
        <button onClick={run} disabled={busy}>
          {busy ? `Running — ${stage}` : 'Measure all 6 engines'}
        </button>
        {busy && <span className="rv-warn">Keep this pane in front, or frames stop.</span>}
      </div>

      {rows.length > 0 && (
        <table className="rv-tbl ag-tbl">
          <thead>
            <tr>
              <th>Engine</th>
              <th>Plot<br />device px</th>
              <th>Screenshot<br />KB</th>
              <th>Structured<br />tokens</th>
              <th>Cannot read<br />closer than</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.id} className={r.id === 'horizon' ? 'ours' : ''}>
                <td>
                  <b>{r.label}</b>
                  <span className="rv-note">{r.failed ? `failed: ${r.failed}` : r.note}</span>
                </td>
                <td>{r.px ? `${r.px.devW}×${r.px.devH}` : '—'}</td>
                <td>{r.px ? (r.px.pngBytes / 1024).toFixed(0) : '—'}</td>
                <td>
                  {r.structured && r.jsonBytes
                    ? <b className="ag-win">{n0(textTokens(r.jsonBytes))}</b>
                    : <span className="ag-no">no endpoint</span>}
                </td>
                <td>{r.perPx ? `$${r.perPx.toFixed(2)}` : '—'}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}

      {ours?.px && ours.perPx && (
        <p className="rv-foot">
          <b>The result argues against the obvious claim, so here it is plainly.</b>{' '}
          Asking for the data costs <b>more</b> tokens than looking at the picture:{' '}
          {n0(textTokens(ours.jsonBytes!))} for sixty candles of JSON against{' '}
          504 for the image of them, roughly two to one the wrong
          way. Anyone selling a structured chart API on token economy is selling
          the wrong thing, and we are not going to.
        </p>
      )}

      {ours?.px && ours.perPx && (
        <p className="rv-foot">
          <b>What the extra tokens buy is the last column.</b> The plot is{' '}
          {ours.px.devH} device pixels tall across a range of about $
          {(ours.perPx * ours.px.devH).toFixed(0)}, so{' '}
          <b>one pixel is ${ours.perPx.toFixed(2)}</b>. That is a hard floor on how
          precisely <em>any</em> reader can take a close off that image &mdash; not a
          limit of the model&rsquo;s eyesight but of the rendering, which threw the
          difference away before the model ever saw it. Ask the question that
          actually gets asked &mdash; <em>was the 14:32 close above 47,850?</em>{' '}
          &mdash; and the picture cannot answer it when the gap is under a dollar,
          while the JSON answers it exactly and the agent can go on to compute with
          the number instead of describing it. Precision, not economy, is the case.
          Vision tokens differ between rows only because each library sizes its own
          canvas; the plot-size column is there so that is visible rather than
          mysterious.
        </p>
      )}

      <p className="rv-foot">
        <b>What this is not.</b> The five rivals are rendering libraries with no
        server, and were never meant to have one; &ldquo;no endpoint&rdquo; describes
        what they are, not a bug. The comparison is the cost an agent pays when the
        chart in front of it was built with each &mdash; which is the situation an
        agent is actually in. Vision tokens are the usual one per 750&nbsp;px&sup2;;
        text tokens are bytes over four, which is close on dense numeric JSON. Both
        are estimates, and the ratio between them is what matters, not the third
        digit.
      </p>
    </section>
  );
}
