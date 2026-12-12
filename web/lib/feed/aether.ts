/**
 * Aether's own market data, shaped as a TradeCanvas DataFeed.
 *
 * Two methods carry the whole contract: `getBars` reaches for history over
 * REST, `subscribeBars` keeps the right edge alive over the binary WebSocket
 * the engine already speaks. Everything else here is optional sugar the
 * widget uses if a feed offers it -- symbol search, a watchlist's quotes --
 * and all of it comes from endpoints that already existed.
 *
 * The one thing worth knowing: TradeCanvas names intervals '1m' and '1d'
 * where the Rust side says '1min' and '1day'. The map below is the only
 * place that difference is allowed to exist.
 */
import { apiBase } from '../transport';

/** TradeCanvas interval -> the engine's interval. */
const TF_OUT: Record<string, string> = {
  '1s': '1s',
  '5s': '5s',
  '1m': '1min',
  '5m': '5min',
  '15m': '15min',
  '1h': '1h',
  '1d': '1day',
};

/** The intervals the engine actually aggregates. Anything else the chart
 *  builds itself by resampling the coarsest of these that divides it. */
export const SUPPORTED = ['1s', '5s', '1m', '5m', '15m', '1h', '1d'] as const;

const MSG_BAR_UPD = 2;
const MSG_BAR_CLOSE = 3;
const HEADER = 8;

const slugOf = (symbol: string) => symbol.replace('/', '-').toUpperCase();
const tfOf = (tf: string) => TF_OUT[tf] ?? '1min';

interface RawBar {
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
  v: number;
}

export interface AetherSymbol {
  symbol: string;
  slug: string;
  price: number;
  bars: Record<string, number>;
}

/** Last seen symbol list, so the watchlist and search do not refetch per keystroke. */
let catalog: AetherSymbol[] = [];
let catalogAt = 0;

async function symbols(): Promise<AetherSymbol[]> {
  if (catalog.length && Date.now() - catalogAt < 10_000) return catalog;
  try {
    const r = await fetch(`${apiBase()}/v1/symbols`);
    if (!r.ok) return catalog;
    const j = await r.json();
    catalog = j.symbols ?? [];
    catalogAt = Date.now();
  } catch {
    /* keep whatever we had; a watchlist going stale beats one that throws */
  }
  return catalog;
}

export function createAetherFeed() {
  return {
    name: 'Aether',
    supportedTimeframes: SUPPORTED as unknown as string[],
    pagesBack: true,

    async getBars(req: {
      symbol: string;
      timeframe: string;
      countBack: number;
      before?: number;
      signal: AbortSignal;
    }) {
      const u = new URL(`${apiBase()}/v1/chart/${slugOf(req.symbol)}`);
      u.searchParams.set('interval', tfOf(req.timeframe));
      // The engine caps a page at 5000; asking for more silently gets 5000
      // back and the chart would think it had hit the start of history.
      u.searchParams.set('limit', String(Math.min(req.countBack, 5000)));
      if (req.before !== undefined) u.searchParams.set('before', String(req.before));

      const r = await fetch(u, { signal: req.signal });
      if (!r.ok) return [];
      const j = await r.json();
      const rows: RawBar[] = j.candles ?? [];
      return rows.map((b) => ({
        time: b.t,
        open: b.o,
        high: b.h,
        low: b.l,
        close: b.c,
        volume: b.v,
      }));
    },

    subscribeBars(
      req: { symbol: string; timeframe: string },
      subscriber: { onBar?: (bar: unknown) => void } | ((bar: unknown) => void),
    ) {
      const push = typeof subscriber === 'function' ? subscriber : subscriber.onBar?.bind(subscriber);
      let ws: WebSocket | null = null;
      let shut = false;
      let backoff = 500;

      const open = () => {
        if (shut) return;
        ws = new WebSocket(apiBase().replace(/^http/, 'ws') + '/ws');
        ws.binaryType = 'arraybuffer';

        ws.onopen = () => {
          backoff = 500;
          // limit 2: the snapshot is discarded here -- history came from
          // getBars -- so there is no reason to pay for a big one.
          ws?.send(JSON.stringify({
            action: 'subscribe',
            symbol: slugOf(req.symbol),
            tf: tfOf(req.timeframe),
            limit: 2,
          }));
        };

        ws.onmessage = (ev) => {
          if (!(ev.data instanceof ArrayBuffer) || !push) return;
          const dv = new DataView(ev.data);
          const kind = dv.getUint8(0);
          if (kind !== MSG_BAR_UPD && kind !== MSG_BAR_CLOSE) return;
          push({
            time: Number(dv.getBigInt64(HEADER, true)),
            open: dv.getFloat64(HEADER + 8, true),
            high: dv.getFloat64(HEADER + 16, true),
            low: dv.getFloat64(HEADER + 24, true),
            close: dv.getFloat64(HEADER + 32, true),
            volume: dv.getFloat64(HEADER + 40, true),
          });
        };

        ws.onclose = () => {
          if (shut) return;
          setTimeout(open, backoff);
          backoff = Math.min(backoff * 2, 8000);
        };
        ws.onerror = () => ws?.close();
      };

      open();
      return () => {
        shut = true;
        ws?.close();
      };
    },

    async resolveSymbol(symbol: string) {
      const found = (await symbols()).find(
        (s) => s.symbol === symbol || s.slug === slugOf(symbol),
      );
      if (!found) return null;
      return {
        symbol: found.symbol,
        name: found.symbol,
        description: found.symbol.replace('/', ' / '),
        type: 'crypto',
        // Crypto trades without a bell. Saying so stops the chart drawing
        // session breaks that do not exist.
        session: '24x7',
        timeZone: 'Etc/UTC',
        priceStep: found.price > 1000 ? 0.01 : 0.0001,
      };
    },

    async searchSymbols(query: string) {
      const q = query.trim().toUpperCase();
      const all = await symbols();
      return all
        .filter((s) => !q || s.symbol.includes(q) || s.slug.includes(q))
        .map((s) => ({
          symbol: s.symbol,
          name: s.symbol,
          description: s.symbol.replace('/', ' / '),
          type: 'crypto',
          session: '24x7',
          timeZone: 'Etc/UTC',
        }));
    },

    subscribeQuotes(want: readonly string[], onQuotes: (q: unknown[]) => void) {
      let shut = false;
      const tick = async () => {
        if (shut) return;
        const all = await symbols();
        if (shut) return;
        const wanted = new Set(want.map(slugOf));
        onQuotes(
          all
            .filter((s) => wanted.has(s.slug))
            .map((s) => ({ symbol: s.symbol, price: s.price, last: s.price })),
        );
      };
      void tick();
      // A watchlist is read, not traded off. One second is plenty and it
      // keeps the symbol catalog warm for search at the same time.
      const h = setInterval(tick, 1000);
      return () => {
        shut = true;
        clearInterval(h);
      };
    },
  };
}
