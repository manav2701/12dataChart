import { Series } from './series';

export const MSG_TICK = 1;
export const MSG_BAR_UPD = 2;
export const MSG_BAR_CLOSE = 3;
export const MSG_SNAPSHOT = 4;
export const MSG_RESYNC = 5;

const HEADER = 8;
const BAR = 48;

export interface Decoded {
  kind: number;
  tf: number;
  sym: number;
  /** Per-channel, where a channel is one (symbol, timeframe). Consecutive. */
  seq: number;
  /** frames the server had to drop for us, on a resync notice */
  skipped?: number;
  /** present for ticks */
  price?: number;
  ts?: number;
  /** number of bars written, for snapshots */
  count?: number;
  /** true when a new bar was appended rather than the last one updated */
  appended?: boolean;
}

/**
 * Read the header without touching the series.
 *
 * Needed because decoding writes as it parses, and a frame for a symbol
 * we have just stopped watching must never reach the series: in-flight
 * BTC bars landing in a freshly-cleared ETH series put a 48,000 print in
 * a 1,480 chart, and the price scale then covers both.
 */
export function peek(buf: ArrayBuffer) {
  if (buf.byteLength < HEADER) return SHORT;
  const dv = new DataView(buf);
  return {
    kind: dv.getUint8(0),
    tf: dv.getUint8(1),
    sym: dv.getUint16(2, true),
    seq: dv.getUint32(4, true),
  };
}

/**
 * Decode one binary frame straight into the series. No intermediate objects,
 * no JSON.parse: a 5000-bar snapshot is 240KB here against ~1.4MB of JSON.
 */
/**
 * What a frame too short to hold a header decodes to.
 *
 * Kind 0 is not a message we send, so every `kind === MSG_*` test below
 * misses it and the caller's switch falls through to doing nothing --
 * which is the correct response to bytes that mean nothing.
 */
const SHORT = { kind: 0, tf: 0, sym: 0, seq: 0 } as const;

export function decode(buf: ArrayBuffer, s: Series): Decoded {
  // Length is checked before every read, not trusted from the header.
  //
  // Without this a frame cut short by a proxy, a half-written buffer or a
  // server mid-deploy threw a RangeError out of the socket's message
  // handler -- which does not reconnect, does not log, and leaves a chart
  // that has simply stopped. The snapshot case was worse: it cleared the
  // series before reading, so a truncated snapshot emptied the chart and
  // then threw on the way out. Found by feeding the decoder random bytes.
  if (buf.byteLength < HEADER) return SHORT;
  const dv = new DataView(buf);
  const has = (n: number) => buf.byteLength >= n;
  const kind = dv.getUint8(0);
  const tf = dv.getUint8(1);
  const sym = dv.getUint16(2, true);
  const seq = dv.getUint32(4, true);

  if (kind === MSG_RESYNC) {
    if (!has(HEADER + 4)) return { kind, tf, sym, seq, skipped: 0 };
    return { kind, tf, sym, seq, skipped: dv.getUint32(HEADER, true) };
  }

  if (kind === MSG_TICK) {
    if (!has(HEADER + 16)) return { kind: 0, tf, sym, seq };
    const ts = Number(dv.getBigInt64(HEADER, true));
    const price = dv.getFloat64(HEADER + 8, true);
    return { kind, tf, sym, seq, ts, price };
  }

  if (kind === MSG_BAR_UPD || kind === MSG_BAR_CLOSE) {
    if (!has(HEADER + BAR)) return { kind: 0, tf, sym, seq };
    const t = Number(dv.getBigInt64(HEADER, true));
    const appended = s.upsert(
      t,
      dv.getFloat64(HEADER + 8, true),
      dv.getFloat64(HEADER + 16, true),
      dv.getFloat64(HEADER + 24, true),
      dv.getFloat64(HEADER + 32, true),
      dv.getFloat64(HEADER + 40, true),
    );
    return { kind, tf, sym, seq, appended };
  }

  if (kind === MSG_SNAPSHOT) {
    if (!has(HEADER + 4)) return { kind: 0, tf, sym, seq };
    const count = dv.getUint32(HEADER, true);
    // Every bar must be present BEFORE the series is thrown away. A
    // snapshot we cannot fully read is not a snapshot; refusing it leaves
    // the chart showing the bars it already had, which is the lesser
    // wrong by a wide margin.
    if (!has(HEADER + 4 + count * BAR)) return { kind: 0, tf, sym, seq, count: 0 };
    s.clear();
    let p = HEADER + 4;
    for (let i = 0; i < count; i++, p += BAR) {
      s.push(
        Number(dv.getBigInt64(p, true)),
        dv.getFloat64(p + 8, true),
        dv.getFloat64(p + 16, true),
        dv.getFloat64(p + 24, true),
        dv.getFloat64(p + 32, true),
        dv.getFloat64(p + 40, true),
      );
    }
    return { kind, tf, sym, seq, count };
  }

  return { kind, tf, sym, seq };
}

export const TF_MS: Record<string, number> = {
  '1s': 1_000,
  '5s': 5_000,
  '1min': 60_000,
  '5min': 300_000,
  '15min': 900_000,
  '1h': 3_600_000,
  '1day': 86_400_000,
};
