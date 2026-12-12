/**
 * The bridge between Aether's command language and the terminal.
 *
 * Chat, voice, another tab and a bare `curl` all produce the same ViewCmd
 * document. On the Horizon page it is applied by lib/viewcmd.ts against
 * Aether's own renderer. On the terminal page it has to be applied to
 * TradeCanvas instead, and the two speak different dialects:
 *
 *   interval   '15min'   here   ->   '15m'      there
 *   indicator  'bb20_2'  here   ->   bb, { period: 20, stdDev: 2 }
 *
 * Keeping both translations in one file is deliberate. The alternative was
 * teaching the Rust parser TradeCanvas's vocabulary, which would have tied
 * the engine's public command language to one charting library.
 */

/** Aether interval -> TradeCanvas timeframe. */
const TF: Record<string, string> = {
  '1s': '1s', '5s': '5s', '1min': '1m', '5min': '5m',
  '15min': '15m', '1h': '1h', '1day': '1d',
};

/** Aether indicator id -> TradeCanvas id and inputs. */
export function toIndicator(id: string): { id: string; params: Record<string, number> } | null {
  const m = /^([a-z]+)([\d_]*)$/.exec(id.toLowerCase());
  if (!m) return null;
  const [, kind, digits] = m;
  const n = digits.split('_').filter(Boolean).map(Number);

  switch (kind) {
    case 'ema': case 'sma': case 'wma': case 'hma': case 'vwma': case 'dema': case 'tema':
      return { id: kind, params: { period: n[0] ?? 20 } };
    case 'rsi':  return { id: 'rsi',  params: { period: n[0] ?? 14 } };
    case 'atr':  return { id: 'atr',  params: { period: n[0] ?? 14 } };
    case 'adx':  return { id: 'adx',  params: { period: n[0] ?? 14 } };
    case 'cci':  return { id: 'cci',  params: { period: n[0] ?? 20 } };
    case 'mfi':  return { id: 'mfi',  params: { period: n[0] ?? 14 } };
    case 'bb':   return { id: 'bb',   params: { period: n[0] ?? 20, stdDev: n[1] ?? 2 } };
    case 'macd': return { id: 'macd', params: { fast: n[0] ?? 12, slow: n[1] ?? 26, signal: n[2] ?? 9 } };
    case 'vwap': return { id: 'vwap', params: {} };
    case 'obv':  return { id: 'obv',  params: {} };
    case 'stoch': case 'stochastic':
      return { id: 'stochastic', params: { period: n[0] ?? 14 } };
    default:
      // Anything else is passed through: the catalogue has 143 ids and the
      // model knows more of them than this switch does.
      return { id: kind, params: n.length ? { period: n[0] } : {} };
  }
}

export interface ViewCmdLike {
  symbol?: string | null;
  interval?: string | null;
  indicators?: string[] | null;
  add?: string[] | null;
  remove?: string[] | null;
  last_ms?: number | null;
  reset?: boolean | null;
}

type Chart = Record<string, (...a: unknown[]) => unknown>;

/** Live instances we added, so `remove` can find them again. */
const live = new Map<string, string>();

function chart(): Chart | null {
  const a = (window as unknown as { __aether?: { chart?: Chart } }).__aether;
  return a?.chart ?? null;
}

function add(c: Chart, aetherId: string) {
  if (live.has(aetherId)) return;
  const spec = toIndicator(aetherId);
  if (!spec) return;
  let instance: unknown = null;
  try {
    instance = c.addIndicator?.(spec.id, spec.params);
  } catch {
    // Wrong input names for an unusual indicator should not lose the
    // indicator; the defaults are nearly always what was wanted anyway.
    try { instance = c.addIndicator?.(spec.id); } catch { /* not in the catalogue */ }
  }
  if (typeof instance === 'string') live.set(aetherId, instance);
}

function drop(c: Chart, aetherId: string) {
  const instance = live.get(aetherId);
  if (!instance) return;
  try { c.removeIndicator?.(instance); } catch { /* already gone */ }
  live.delete(aetherId);
}

/**
 * Apply one command to the terminal. Returns a short human sentence saying
 * what changed, or null when nothing did -- the caller speaks it.
 */
export function applyToTerminal(cmd: ViewCmdLike): string | null {
  const c = chart();
  if (!c) return null;
  const said: string[] = [];

  if (cmd.symbol) {
    try { c.setSymbol?.(cmd.symbol); said.push(cmd.symbol); } catch { /* unknown symbol */ }
  }
  if (cmd.interval) {
    const tf = TF[cmd.interval] ?? cmd.interval;
    try { c.setTimeframe?.(tf); said.push(tf); } catch { /* unknown interval */ }
  }

  // `indicators` is the complete set; `add`/`remove` are a delta. Doing the
  // set first means a command carrying both still ends up right.
  if (cmd.indicators) {
    for (const id of [...live.keys()]) if (!cmd.indicators.includes(id)) drop(c, id);
    for (const id of cmd.indicators) add(c, id);
    said.push(cmd.indicators.length ? cmd.indicators.join(', ') : 'no indicators');
  }
  if (cmd.remove) { for (const id of cmd.remove) drop(c, id); said.push(`dropped ${cmd.remove.join(', ')}`); }
  if (cmd.add) { for (const id of cmd.add) add(c, id); said.push(cmd.add.join(', ')); }

  if (cmd.reset) {
    try { c.scrollToEnd?.(); said.push('back to the live edge'); } catch { /* fine */ }
  }
  if (cmd.last_ms) {
    try {
      const to = Date.now();
      c.setVisibleRange?.({ from: to - cmd.last_ms, to });
      said.push('zoomed');
    } catch { /* fine */ }
  }

  return said.length ? said.join(' \u00b7 ') : null;
}

/** True once the terminal has published itself. */
export const terminalReady = () => chart() !== null;
