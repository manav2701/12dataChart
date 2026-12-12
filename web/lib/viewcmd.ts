/**
 * Applying a view command.
 *
 * The same document arrives three ways — as the reply to a chat message,
 * over the SSE stream when another agent or another tab drives the chart,
 * and from a bare `curl` someone runs on stage — and all three land here.
 * Every field is optional and every operation is idempotent, which is what
 * lets the chat reply and the broadcast of that same reply both be applied
 * without the chart flickering or double-counting an indicator.
 */

export interface HorizonView {
  on?: boolean;
  steps?: number;
  model?: string;
  touches_above?: number;
  touches_below?: number;
  clear_condition?: boolean;
}

export interface ViewCmd {
  symbol?: string;
  interval?: string;
  indicators?: string[];
  add?: string[];
  remove?: string[];
  from?: number;
  to?: number;
  last_ms?: number;
  horizon?: HorizonView;
  reset?: boolean;
  note?: string;
}

/** What the page has to change, resolved from a command. */
export interface Applied {
  symbol?: string;
  interval?: string;
  /** The complete indicator id set after the command, when it changed. */
  indicators?: string[];
  horizonOn?: boolean;
  horizonSteps?: number;
  horizonModel?: string;
  /** A price level to condition on; null clears the condition. */
  condition?: number | null;
  note?: string;
  /** Applied straight to the renderer rather than through React state. */
  view?: { kind: 'last'; ms: number } | { kind: 'range'; from: number; to: number } | { kind: 'reset' };
}

const SLUG = (s: string) => s.replace('/', '-').toUpperCase();

/**
 * Resolve a command against what is currently shown.
 *
 * Pure: it reads the current state and returns the changes, so React owns
 * the state and this file owns the rules. The alternative — letting the
 * command handler call six setters — made the ordering of symbol change
 * versus indicator change matter, which is exactly the kind of thing that
 * breaks once under a projector.
 */
export function resolve(
  cmd: ViewCmd,
  now: { symbol: string; interval: string; indicators: string[] },
): Applied {
  const out: Applied = {};

  if (cmd.symbol && SLUG(cmd.symbol) !== SLUG(now.symbol)) {
    out.symbol = SLUG(cmd.symbol);
  }
  if (cmd.interval && cmd.interval !== now.interval) {
    out.interval = cmd.interval;
  }

  // Indicators: replace, then add, then remove — in that order, so
  // {indicators: [], add: ['rsi14']} means "clear everything, then RSI"
  // rather than depending on which key the model wrote first.
  if (cmd.indicators || cmd.add || cmd.remove) {
    let set = cmd.indicators ? [...cmd.indicators] : [...now.indicators];
    for (const id of cmd.add ?? []) if (!set.includes(id)) set.push(id);
    if (cmd.remove?.length) {
      const drop = new Set(cmd.remove);
      set = set.filter((id) => !drop.has(id));
    }
    out.indicators = set;
  }

  if (cmd.reset) {
    out.view = { kind: 'reset' };
  } else if (typeof cmd.last_ms === 'number') {
    out.view = { kind: 'last', ms: cmd.last_ms };
  } else if (typeof cmd.from === 'number' && typeof cmd.to === 'number') {
    out.view = { kind: 'range', from: cmd.from, to: cmd.to };
  }

  const h = cmd.horizon;
  if (h) {
    if (typeof h.on === 'boolean') out.horizonOn = h.on;
    if (typeof h.steps === 'number') out.horizonSteps = h.steps;
    if (h.model) out.horizonModel = h.model;
    if (typeof h.touches_above === 'number') out.condition = h.touches_above;
    else if (typeof h.touches_below === 'number') out.condition = h.touches_below;
    else if (h.clear_condition) out.condition = null;
    // Asking for a scenario implies wanting to see it.
    if (out.condition != null && out.horizonOn === undefined) out.horizonOn = true;
  }

  if (cmd.note) out.note = cmd.note;
  return out;
}

/** Post a view command without a language model anywhere in the path. */
export async function postView(base: string, symbol: string, cmd: ViewCmd) {
  const r = await fetch(`${base}/v1/view/${SLUG(symbol)}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(cmd),
  });
  return r.ok;
}
