'use client';

/**
 * The professional terminal.
 *
 * Aether's own renderer still exists and still does the thing nothing else
 * does -- the Horizon cone, the hindcast -- but a trading desk also expects
 * 25 chart types, 76 drawing tools and a depth ladder, and hand-rolling
 * those would have cost the whole window and produced worse versions. So
 * this screen mounts TradeCanvas (MIT) on Aether's own feed: the Rust engine
 * is still the only source of a bar, and the drawing surface is borrowed.
 *
 * The one line that matters for everything else in the product is in
 * `onReady`: it publishes the live chart on `window.__aether`, which is how
 * the chat and the voice agent drive the screen without a second data path.
 */

import { useEffect, useRef, useState } from 'react';
import { createAetherFeed } from '../lib/feed/aether';
import { applyToTerminal } from '../lib/bridge';
import { gambitTheme, CANDLE_SCHEMES, type CandleScheme } from '../lib/gambit';

const ALL_CHART_TYPES = [
  'candlestick', 'hollowCandle', 'heikinAshi', 'smoothedHeikinAshi', 'bar',
  'hlcBars', 'hiLo', 'line', 'stepLine', 'spline', 'lineWithMarkers', 'dots',
  'area', 'stepArea', 'hlcArea', 'baseline', 'columns', 'equivolume',
  'volumeCandles', 'renko', 'lineBreak', 'kagi', 'pointAndFigure',
  'rangeBars', 'footprint',
] as const;

const TIMEFRAMES = ['1s', '5s', '1m', '5m', '15m', '1h', '4h', '1d'] as const;

const FAVOURITE_TOOLS = [
  'trendLine', 'horizontalLine', 'ray', 'rectangle', 'fibRetracement',
  'longPosition', 'measure', 'text',
] as const;

export default function Terminal({ scheme = 'classic' }: { scheme?: CandleScheme }) {
  const host = useRef<HTMLDivElement>(null);
  const widget = useRef<{ destroy?: () => void; setTheme?: (t: unknown) => void } | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [ready, setReady] = useState(false);

  // Mount once. The widget is imperative and owns its own DOM, so letting
  // React re-create it on every prop change would throw away the user's
  // drawings and layout -- the two things they would most mind losing.
  // Listen for view commands from the SERVER, not just from the assistant
  // in this tab.
  //
  // Every agent path -- the voice session, /v1/chat, the MCP tool, a plain
  // curl -- ends at `push_view`, which broadcasts. Until now only the
  // assistant component applied anything, so an agent talking to the API
  // changed the chart for nobody. This is the "charts for people AND
  // agents" promise actually wired up: whatever moves the chart moves it
  // for everyone watching.
  useEffect(() => {
    if (!ready) return;
    const es = new EventSource('/v1/events');
    es.addEventListener('view', (e) => {
      try {
        // This stream names the symbol in the payload rather than the path,
        // so the command is one level down.
        const env = JSON.parse((e as MessageEvent).data);
        applyToTerminal(env.data ?? env);
      } catch { /* a command we do not understand leaves the chart alone */ }
    });
    return () => es.close();
  }, [ready]);

  useEffect(() => {
    if (!host.current) return;
    let dead = false;

    (async () => {
      try {
        const { ChartWidget } = await import('@tradecanvas/chart/widget');
        if (dead || !host.current) return;

        const w = new ChartWidget(host.current, {
          symbol: 'BTC/USD',
          timeframe: '1m',
          theme: gambitTheme(scheme) as never,
          feed: createAetherFeed() as never,

          symbols: ['BTC/USD', 'ETH/USD', 'SOL/USD', 'XRP/USD'],
          timeframes: TIMEFRAMES as never,
          chartTypes: ALL_CHART_TYPES as never,
          customTimeframes: true,
          intervalTyping: true,

          // Everything a desk reaches for, on.
          toolbar: true,
          drawingTools: true,
          drawingFavorites: FAVOURITE_TOOLS as never,
          settings: true,
          statusBar: true,
          rangeBar: true,
          indicatorLegend: true,
          indicatorTemplates: true,
          objectTree: true,
          alerts: true,
          watchlist: true,
          symbolInfo: true,
          navigation: true,
          fullscreen: true,
          depthLadder: true,
          tape: true,
          layouts: true,
          shareUrl: true,
          trading: true,
          confirmOrders: true,
          accountPanel: true,
          dragDropImport: true,
          resampleTimeframes: true,
          replayAnimate: true,

          // 120,000 one-minute bars are in the ring. Letting the chart page
          // back through all of them is the whole point of the Rust side.
          historyLimit: 200_000,
          historyPageSize: 5_000,
          persistSettings: true,
          persistLayouts: true,

          onReady: (chart: unknown, instance: unknown) => {
            // The bridge. Chat and voice both drive the screen through this,
            // so there is exactly one chart and one source of truth.
            (window as unknown as Record<string, unknown>).__aether = { chart, widget: instance };
            window.dispatchEvent(new CustomEvent('aether:ready'));
            if (!dead) setReady(true);
          },
        } as never);

        widget.current = w as never;
      } catch (e) {
        setErr(e instanceof Error ? e.message : String(e));
      }
    })();

    return () => {
      dead = true;
      widget.current?.destroy?.();
      widget.current = null;
      delete (window as unknown as Record<string, unknown>).__aether;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // A scheme change is a theme swap, not a remount: the drawings stay.
  useEffect(() => {
    widget.current?.setTheme?.(gambitTheme(scheme) as never);
  }, [scheme]);

  return (
    <div className="term">
      <div ref={host} className="term-host" />
      {!ready && !err && (
        <div className="term-boot">
          <span className="term-boot-dot" />
          Loading the terminal
        </div>
      )}
      {err && (
        <div className="term-boot term-boot-err">
          The terminal failed to start: {err}
          <br />
          <span className="dim">
            Aether&rsquo;s own renderer is unaffected &mdash; the Horizon view still works.
          </span>
        </div>
      )}
    </div>
  );
}

export { CANDLE_SCHEMES };
