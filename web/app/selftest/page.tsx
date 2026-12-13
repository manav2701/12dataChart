'use client';

/**
 * The teardown receipt.
 *
 * "destroy() cleans up after itself" is the kind of claim everyone makes
 * and nobody checks, because the failure is invisible: a leaked rAF loop
 * or an orphaned socket costs nothing you can see until the page has been
 * open for an hour. So this page counts.
 *
 * It patches the four things an engine can leave behind --
 * requestAnimationFrame, setInterval/setTimeout, addEventListener on
 * window, and WebSocket -- then mounts and destroys the whole stack a
 * number of times and reports the balance. Every number should be zero.
 * A number that is not zero is a leak, and it is this page's job to say
 * so rather than let it be discovered on stage.
 */

import { useCallback, useState } from 'react';
import { Series } from '../../lib/series';
import { ChartEngine } from '../../lib/render/engine';
import { Feed } from '../../lib/transport';
import { parseSpec } from '../../lib/indicators';

interface Row { name: string; created: number; released: number }

const ROUNDS = 25;

export default function SelfTest() {
  const [rows, setRows] = useState<Row[] | null>(null);
  const [busy, setBusy] = useState(false);

  const run = useCallback(async () => {
    setBusy(true);
    setRows(null);

    const w = window as unknown as Record<string, unknown>;
    const realRaf = window.requestAnimationFrame.bind(window);
    const realCancel = window.cancelAnimationFrame.bind(window);
    const realSetI = window.setInterval.bind(window);
    const realClearI = window.clearInterval.bind(window);
    const realSetT = window.setTimeout.bind(window);
    const realClearT = window.clearTimeout.bind(window);
    const realAdd = window.addEventListener.bind(window);
    const realRemove = window.removeEventListener.bind(window);
    const RealWS = window.WebSocket;

    const live = {
      raf: new Set<number>(),
      interval: new Set<number>(),
      timeout: new Set<number>(),
      listener: new Set<string>(),
      socket: new Set<WebSocket>(),
    };
    const made = { raf: 0, interval: 0, timeout: 0, listener: 0, socket: 0 };

    // The engine schedules the next frame from inside the current one, so
    // a live rAF id is replaced rather than leaked. Only the id still
    // outstanding when the loop stops matters, which is what tracking the
    // set rather than the count gives us.
    window.requestAnimationFrame = (cb) => {
      const id = realRaf((t) => { live.raf.delete(id); cb(t); });
      live.raf.add(id); made.raf++;
      return id;
    };
    window.cancelAnimationFrame = (id) => { live.raf.delete(id); realCancel(id); };
    // @ts-expect-error patched for the duration of the check
    window.setInterval = (fn: TimerHandler, ms?: number) => {
      const id = realSetI(fn, ms) as unknown as number;
      live.interval.add(id); made.interval++;
      return id;
    };
    // @ts-expect-error patched for the duration of the check
    window.clearInterval = (id: number) => { live.interval.delete(id); realClearI(id); };
    // @ts-expect-error patched for the duration of the check
    window.setTimeout = (fn: TimerHandler, ms?: number) => {
      const id = realSetT(() => { live.timeout.delete(id); (fn as () => void)(); }, ms) as unknown as number;
      live.timeout.add(id); made.timeout++;
      return id;
    };
    // @ts-expect-error patched for the duration of the check
    window.clearTimeout = (id: number) => { live.timeout.delete(id); realClearT(id); };

    let seq = 0;
    const keys = new WeakMap<object, string>();
    // @ts-expect-error patched for the duration of the check
    window.addEventListener = (type: string, fn: EventListener, opts?: unknown) => {
      let k = keys.get(fn as unknown as object);
      if (!k) { k = `${type}#${seq++}`; keys.set(fn as unknown as object, k); }
      live.listener.add(k); made.listener++;
      realAdd(type, fn, opts as AddEventListenerOptions);
    };
    // @ts-expect-error patched for the duration of the check
    window.removeEventListener = (type: string, fn: EventListener, opts?: unknown) => {
      const k = keys.get(fn as unknown as object);
      if (k) live.listener.delete(k);
      realRemove(type, fn, opts as AddEventListenerOptions);
    };

    class CountedWS extends RealWS {
      constructor(url: string | URL, protocols?: string | string[]) {
        super(url, protocols);
        live.socket.add(this); made.socket++;
        this.addEventListener('close', () => live.socket.delete(this));
      }
      close(code?: number, reason?: string) {
        live.socket.delete(this);
        super.close(code, reason);
      }
    }
    window.WebSocket = CountedWS;

    const host = document.createElement('div');
    host.style.cssText = 'position:absolute;left:-9999px;width:800px;height:400px';
    document.body.appendChild(host);

    try {
      for (let i = 0; i < ROUNDS; i++) {
        const series = new Series(5_000);
        const engine = new ChartEngine(host, series, 60_000);
        engine.setIndicators(['ema20', 'rsi14'].map(parseSpec).filter((x) => x !== null));
        const feed = new Feed(series, { onFrame: () => {}, onStatus: () => {} });
        feed.subscribe('BTC-USD', '1min', 500);
        // One frame, so the loop is genuinely running when we tear it down.
        await new Promise((r) => realRaf(() => r(null)));
        feed.close();
        engine.destroy();
      }
      // Give anything that was going to fire a chance to fire.
      await new Promise((r) => realSetT(r, 400));
    } finally {
      host.remove();
      window.requestAnimationFrame = realRaf;
      window.cancelAnimationFrame = realCancel;
      window.setInterval = realSetI;
      window.clearInterval = realClearI;
      window.setTimeout = realSetT;
      window.clearTimeout = realClearT;
      window.addEventListener = realAdd;
      window.removeEventListener = realRemove;
      w.WebSocket = RealWS;
    }

    setRows([
      { name: 'animation frames', created: made.raf, released: made.raf - live.raf.size },
      { name: 'intervals', created: made.interval, released: made.interval - live.interval.size },
      { name: 'timeouts', created: made.timeout, released: made.timeout - live.timeout.size },
      { name: 'window listeners', created: made.listener, released: made.listener - live.listener.size },
      { name: 'web sockets', created: made.socket, released: made.socket - live.socket.size },
      { name: 'canvases in the DOM', created: ROUNDS * 3, released: ROUNDS * 3 - host.childElementCount },
    ]);
    setBusy(false);
  }, []);

  const leaked = rows?.some((r) => r.created !== r.released);

  return (
    <main className="shell">
      <header className="shell-bar">
        <a className="shell-mark" href="/"><span className="shell-mark-dot" />Horizon</a>
        <nav className="shell-nav">
          <a href="/terminal/">Terminal</a>
          <a href="/forecast/">Forecast</a>
          <a href="/selftest/" className="on">Teardown</a>
        </nav>
      </header>

      <div className="st">
        <h1>Does destroy() actually destroy?</h1>
        <p className="st-lede">
          Mounts the engine, the indicator set and the socket {ROUNDS} times,
          runs a frame of each, then tears them down &mdash; counting every
          animation frame, timer, window listener, socket and canvas created
          along the way. Created and released should be the same number.
        </p>

        <button className="btn btn-solid" onClick={run} disabled={busy}>
          {busy ? `Running ${ROUNDS} cycles…` : `Run ${ROUNDS} mount/destroy cycles`}
        </button>

        {rows && (
          <>
            <table className="st-table">
              <thead>
                <tr><th>resource</th><th>created</th><th>released</th><th /></tr>
              </thead>
              <tbody>
                {rows.map((r) => (
                  <tr key={r.name} className={r.created === r.released ? '' : 'st-bad'}>
                    <td>{r.name}</td>
                    <td>{r.created}</td>
                    <td>{r.released}</td>
                    <td>{r.created === r.released ? 'clean' : `${r.created - r.released} left behind`}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            <p className={leaked ? 'st-verdict st-bad' : 'st-verdict'}>
              {leaked
                ? 'Something is leaking. The row above says what.'
                : 'Nothing left behind.'}
            </p>
          </>
        )}
      </div>
    </main>
  );
}
