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

export interface DrawLike {
  tool: string;
  from_t?: number | null;
  to_t?: number | null;
  from_price?: number | null;
  to_price?: number | null;
  text?: string | null;
}

export interface ViewCmdLike {
  symbol?: string | null;
  interval?: string | null;
  indicators?: string[] | null;
  add?: string[] | null;
  remove?: string[] | null;
  last_ms?: number | null;
  reset?: boolean | null;
  draw?: DrawLike[] | null;
  chart_type?: string | null;
}

/** How many anchors each tool needs. Anything unlisted takes two. */
const ANCHORS: Record<string, number> = {
  horizontalLine: 1, horizontalRay: 1, verticalLine: 1, crossLine: 1,
  priceLabel: 1, text: 1, note: 1, arrowMark: 1, flag: 1, icon: 1,
  parallelChannel: 3, disjointChannel: 3, pitchfork: 3, schiffPitchfork: 3,
  modifiedSchiffPitchfork: 3, gannFan: 2, triangle: 3, headAndShoulders: 3,
  longPosition: 3, shortPosition: 3, riskReward: 3,
};

type Chart = Record<string, (...a: unknown[]) => unknown>;

/** Live instances we added, so `remove` can find them again. */
const live = new Map<string, string>();

function chart(): Chart | null {
  const a = (window as unknown as { __aether?: { chart?: Chart } }).__aether;
  return a?.chart ?? null;
}

/**
 * The widget, when there is one.
 *
 * Symbol, timeframe and chart type have to go through the WIDGET, not the
 * headless chart. Both objects have a `setSymbol`, which is the trap: the
 * chart's changes an internal label and nothing else, so the call appears
 * to work and the screen does not move. The widget owns the data feed and
 * the toolbar, so it refetches and its buttons stay in step.
 */
function widget(): Record<string, (...a: unknown[]) => unknown> | null {
  const a = (window as unknown as { __aether?: { widget?: unknown } }).__aether;
  return (a?.widget as Record<string, (...a: unknown[]) => unknown>) ?? null;
}

/**
 * Run `go` once the chart's data has actually been replaced.
 *
 * Changing symbol or interval starts an async load. Anything anchored to
 * the bars has to wait for it: a trend line placed in the same breath as
 * "put it on the five minute" was anchored to one-minute bar times that
 * stopped existing a moment later, so the line was real, had sensible
 * prices, and sat nowhere on the visible chart.
 *
 * It waits for the bars to change rather than for a fixed delay, because
 * a slow load is exactly when a fixed delay is wrong.
 */
function whenBarsSettle(c: Chart, go: () => void): void {
  const sig = () => {
    const b = (c.getData?.() ?? []) as unknown as { time: number }[];
    return b.length ? `${b.length}:${b[0].time}:${b[b.length - 1].time}` : '';
  };
  const before = sig();
  const t0 = Date.now();
  const tick = () => {
    // Give up after a second and a half and draw anyway: a drawing in
    // roughly the right place beats no drawing and no explanation.
    if (sig() !== before || Date.now() - t0 > 1500) { go(); return; }
    setTimeout(tick, 60);
  };
  setTimeout(tick, 60);
}

/** Read the first of these getters that exists, widget before chart. */
function cur(names: string[]): unknown {
  const w = widget() as unknown as Record<string, unknown> | null;
  const c = chart() as unknown as Record<string, unknown> | null;
  for (const host of [w, c]) {
    if (!host) continue;
    for (const n of names) {
      const f = host[n];
      if (typeof f === 'function') {
        try { return (f as () => unknown).call(host); } catch { /* next */ }
      }
    }
  }
  return undefined;
}

/** Call the first of these that exists, widget before chart. */
function drive(names: string[], ...args: unknown[]): boolean {
  const w = widget() as unknown as Record<string, unknown> | null;
  const c = chart() as unknown as Record<string, unknown> | null;
  for (const host of [w, c]) {
    if (!host) continue;
    for (const n of names) {
      const f = host[n];
      if (typeof f === 'function') {
        try { (f as (...a: unknown[]) => unknown).call(host, ...args); return true; }
        catch { /* try the next one */ }
      }
    }
  }
  return false;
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
    // The agent's tool schema speaks slugs ("ETH-USD") because that is what
    // the REST paths use; the feed speaks display names ("ETH/USD"). One
    // of them has to convert and it should not be the model.
    const sym = cmd.symbol.includes('/') ? cmd.symbol : cmd.symbol.replace('-', '/');
    // Setting the symbol it is already on is not free: it starts a fresh
    // data load, and anything applied in the same command -- an indicator,
    // a drawing -- is wiped when that load lands. /v1/view names the
    // current symbol on every call, so this was most of them.
    if (sym !== cur(['getSymbol']) && drive(['setSymbol'], sym)) said.push(sym);
  }
  if (cmd.interval) {
    const tf = TF[cmd.interval] ?? cmd.interval;
    if (tf !== cur(['getTimeframe', 'getInterval']) && drive(['handleTimeframe', 'switchTimeframe', 'setTimeframe'], tf)) {
      said.push(tf);
    }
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

  if (cmd.chart_type) {
    const ty = cmd.chart_type;
    if (ty !== cur(['getChartType']) && drive(['applyChartType', 'setChartType'], ty)) {
      said.push(ty);
    }
    // Changing symbol or interval starts an async reload, and when that
    // lands the widget re-applies its own chart type -- so "bitcoin on the
    // five minute as renko" set renko and then quietly became candles
    // again. Set it once more after the data settles.
    if (cmd.symbol || cmd.interval) {
      setTimeout(() => drive(['applyChartType', 'setChartType'], ty), 450);
      setTimeout(() => drive(['applyChartType', 'setChartType'], ty), 1200);
    }
  }

  if (cmd.draw) {
    const todo = cmd.draw;
    const paint = () => todo.map((d) => drawOne(c, d)).filter(Boolean);
    if (cmd.symbol || cmd.interval) {
      // The bars these anchor to are being replaced right now.
      whenBarsSettle(c, () => {
        const n = paint().length;
        if (n < todo.length) {
          console.warn(`[aether] ${todo.length - n} drawing(s) could not be placed`);
        }
      });
      said.push(`drew ${todo.length} ${todo.length === 1 ? 'object' : 'objects'}`);
    } else {
      const done = paint();
      if (done.length) said.push(`drew ${done.length} ${done.length === 1 ? 'object' : 'objects'}`);
    }
  }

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

interface Bar { time: number; open: number; high: number; low: number; close: number }

/**
 * Turn one drawing request into anchors.
 *
 * The server deliberately sent no prices unless the person named them, so
 * this is where "from the 13th to the 14th" becomes two points. The window's
 * swing high and low are the anchors, and the ORDER matters: a Fibonacci
 * retracement drawn high-to-low reads its levels upside down against one
 * drawn low-to-high, so the direction follows the window's own trend.
 */
function anchorsFor(c: Chart, d: DrawLike): { time: number; price: number }[] | null {
  const bars = (c.getData?.() ?? []) as unknown as Bar[];
  if (!bars.length) return null;

  // An unnamed window means "what I am looking at" -- and that is the
  // VISIBLE range, not every bar loaded. Reading the whole dataset put
  // the swing high and low of seventeen days of history on a chart
  // showing three hours, so the drawing was real, correctly priced, and
  // hours off the left edge. "It says it drew a trend line and I cannot
  // see one" was exactly right.
  const vis = c.getVisibleTimeRange?.() as { from: number; to: number } | undefined;
  const first = vis?.from ?? bars[0].time;
  const last = vis?.to ?? bars[bars.length - 1].time;
  const t0 = Math.max(bars[0].time, d.from_t ?? first);
  const t1 = Math.min(bars[bars.length - 1].time, d.to_t ?? last);
  let win = bars.filter((b) => b.time >= t0 && b.time <= t1);
  // A named window with no bars in it is almost always a bad timestamp --
  // a model once asked for January 2023 on a chart holding three hours of
  // today. Falling back to what is on screen draws something useful and
  // obviously wrong if it was wrong, which beats drawing nothing and
  // reporting success.
  if (!win.length) {
    win = bars.filter((b) => b.time >= first && b.time <= last);
  }
  if (!win.length) win = bars;

  let hi = -Infinity, lo = Infinity, hiT = win[0].time, loT = win[0].time;
  for (const b of win) {
    if (b.high > hi) { hi = b.high; hiT = b.time; }
    if (b.low < lo) { lo = b.low; loT = b.time; }
  }

  const need = ANCHORS[d.tool] ?? 2;
  const pA = d.from_price ?? undefined;
  const pB = d.to_price ?? undefined;

  if (need === 1) {
    return [{ time: win[win.length - 1].time, price: pA ?? win[win.length - 1].close }];
  }

  // Named prices win outright; otherwise follow the swing, earliest first.
  let a: { time: number; price: number };
  let b: { time: number; price: number };
  if (pA !== undefined && pB !== undefined) {
    a = { time: win[0].time, price: pA };
    b = { time: win[win.length - 1].time, price: pB };
  } else if (hiT <= loT) {
    a = { time: hiT, price: hi };
    b = { time: loT, price: lo };
  } else {
    a = { time: loT, price: lo };
    b = { time: hiT, price: hi };
  }

  if (need === 2) return [a, b];
  // A third anchor parallels the move, half its height away, which is a
  // sane opening channel the user can then drag.
  return [a, b, { time: b.time, price: b.price + (a.price - b.price) * 0.5 }];
}

/** Put one drawing on the chart. Returns its spoken name, or null. */
function drawOne(c: Chart, d: DrawLike): string | null {
  const anchors = anchorsFor(c, d);
  if (!anchors) return null;
  try {
    const id = c.addDrawing?.({
      type: d.tool,
      anchors,
      ...(d.text ? { style: { text: d.text } } : {}),
    } as unknown as never);
    return typeof id === 'string' ? d.tool : null;
  } catch {
    return null;
  }
}

/** True once the terminal has published itself. */
export const terminalReady = () => chart() !== null;
