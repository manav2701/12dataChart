/**
 * Applying an agent's view command to Aether's own engine.
 *
 * This replaces the adapter that used to translate the same commands for a
 * third-party widget. It is shorter for one reason: there is no longer a
 * second chart to keep in step, so nothing here has to poll for the other
 * side to settle, re-apply a setting a reload silently reverted, or guess
 * which of two objects owns a method. The engine either did it or threw.
 */
import type { ChartEngine } from './render/engine';
import type { Anno } from './render/layers';
import type { Series } from './series';
import { CHART_TYPES, type ChartType } from './render/styles';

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

/**
 * The drawing vocabulary an agent may use, mapped onto the shapes this
 * renderer actually has.
 *
 * Being honest about this mattered more than being exhaustive. The old
 * widget advertised seventy-six tools; an agent that asks for a Gann fan
 * and silently gets a trend line has been lied to. Anything not in this
 * table is refused by name, and the assistant says so.
 */
const SHAPE: Record<string, Anno['shape']> = {
  trendLine: 'trend',
  line: 'trend',
  arrow: 'trend',
  ray: 'ray',
  extendedLine: 'ray',
  horizontalLine: 'level',
  horizontalRay: 'level',
  priceLine: 'level',
  priceLabel: 'level',
  rectangle: 'zone',
  zone: 'zone',
  range: 'zone',
  priceRange: 'zone',
  fibRetracement: 'fib',
  fib: 'fib',
  fibonacci: 'fib',
  marker: 'marker',
  arrowMark: 'marker',
  flag: 'marker',
  text: 'note',
  note: 'note',
  callout: 'note',
};

export function knownTool(tool: string) {
  return tool in SHAPE;
}

export function chartTypeOf(name: string): ChartType | null {
  const t = name as ChartType;
  return CHART_TYPES.includes(t) ? t : null;
}

/**
 * Where to put a drawing the agent did not fully specify.
 *
 * It reads the bars that are ON SCREEN, not the whole series. An agent
 * that names no window means "here, where I am looking", and anchoring to
 * the first and last bar of a month of history put the shape hours off the
 * left edge -- drawn, reported as drawn, and invisible. If the agent names
 * a window that holds no bars, which a model inventing a timestamp will
 * do, the visible range is used instead.
 */
function anchors(e: ChartEngine, s: Series, d: DrawLike) {
  if (s.len === 0) return null;
  const vis = e.visibleRange();
  let i0 = vis.first;
  let i1 = vis.last;

  if (d.from_t != null) {
    const i = s.indexAt(d.from_t);
    if (i >= 0 && i < s.len) i0 = i;
  }
  if (d.to_t != null) {
    const i = s.indexAt(d.to_t);
    if (i >= 0 && i < s.len) i1 = i;
  }
  if (i1 <= i0) { i0 = vis.first; i1 = vis.last; }
  if (i1 <= i0) { i0 = 0; i1 = s.len - 1; }

  // A price the agent did not give is taken from the bar it anchored to,
  // which is what someone pointing at the chart would have meant.
  const p0 = d.from_price ?? s.c[i0];
  const p1 = d.to_price ?? s.c[i1];
  return { t: s.t[i0], t2: s.t[i1], price: p0, price2: p1 };
}

let nextId = -1;

export interface DriveResult {
  /** Human-readable summary of what changed, or null if nothing did. */
  note: string | null;
  /** Tools the agent asked for that this renderer does not have. */
  refused: string[];
}

export function applyToChart(
  e: ChartEngine,
  s: Series,
  cmd: ViewCmdLike,
  opts: {
    symbol: string;
    interval: string;
    indicators: string[];
    setSymbol: (v: string) => void;
    setInterval: (v: string) => void;
    setIndicators: (v: string[]) => void;
    setChartType: (v: ChartType) => void;
  },
): DriveResult {
  const did: string[] = [];
  const refused: string[] = [];

  if (cmd.chart_type) {
    const t = chartTypeOf(cmd.chart_type);
    if (t) {
      if (t !== e.chartType) {
        // Through React, not straight at the engine: the toolbar reads the
        // same state, and setting only the engine left the two disagreeing
        // -- the chart changed and the dropdown still named the old type,
        // until the next render put the old type back.
        opts.setChartType(t);
        did.push(t);
      }
    } else {
      refused.push(cmd.chart_type);
    }
  }

  // Symbol and interval go through React, because the socket subscription
  // and the panels hang off them. Re-setting the current one would restart
  // the feed and throw away the view, so it is a no-op when unchanged.
  const sym = cmd.symbol ? cmd.symbol.replace('/', '-') : null;
  if (sym && sym !== opts.symbol) { opts.setSymbol(sym); did.push(sym); }
  if (cmd.interval && cmd.interval !== opts.interval) {
    opts.setInterval(cmd.interval);
    did.push(cmd.interval);
  }

  if (cmd.indicators || cmd.add || cmd.remove) {
    const set = new Set(cmd.indicators ?? opts.indicators);
    for (const a of cmd.add ?? []) set.add(a);
    for (const r of cmd.remove ?? []) set.delete(r);
    const next = [...set];
    if (next.join() !== opts.indicators.join()) {
      opts.setIndicators(next);
      did.push(`${next.length} indicator${next.length === 1 ? '' : 's'}`);
    }
  }

  if (cmd.reset) { e.resetView(); did.push('reset'); }
  else if (cmd.last_ms) { e.showLast(cmd.last_ms); did.push('zoomed'); }

  for (const d of cmd.draw ?? []) {
    const shape = SHAPE[d.tool];
    if (!shape) { refused.push(d.tool); continue; }
    const at = anchors(e, s, d);
    if (!at) { refused.push(d.tool); continue; }
    e.addAnno({
      id: nextId--,
      symbol: opts.symbol,
      interval: opts.interval,
      shape,
      t: at.t,
      price: at.price,
      t2: shape === 'level' || shape === 'marker' || shape === 'note' ? null : at.t2,
      price2: shape === 'level' || shape === 'marker' || shape === 'note' ? null : at.price2,
      text: d.text ?? '',
      author: 'agent',
      tone: 'info',
      confidence: null,
    });
    did.push(d.tool);
  }

  return { note: did.length ? did.join(', ') : null, refused };
}
