import { CHART_TYPES } from './render/styles.js';
export function panelOf(name) {
    return name === 'none' || name === 'horizon' || name === 'replay' ? name : null;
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
const SHAPE = {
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
export function knownTool(tool) {
    return tool in SHAPE;
}
export function chartTypeOf(name) {
    const t = name;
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
function anchors(e, s, d) {
    if (s.len === 0)
        return null;
    const vis = e.visibleRange();
    let i0 = vis.first;
    let i1 = vis.last;
    if (d.from_t != null) {
        const i = s.indexAt(d.from_t);
        if (i >= 0 && i < s.len)
            i0 = i;
    }
    if (d.to_t != null) {
        const i = s.indexAt(d.to_t);
        if (i >= 0 && i < s.len)
            i1 = i;
    }
    if (i1 <= i0) {
        i0 = vis.first;
        i1 = vis.last;
    }
    if (i1 <= i0) {
        i0 = 0;
        i1 = s.len - 1;
    }
    // A price the agent did not give is taken from the bar it anchored to,
    // which is what someone pointing at the chart would have meant.
    const p0 = d.from_price ?? s.c[i0];
    const p1 = d.to_price ?? s.c[i1];
    return { t: s.t[i0], t2: s.t[i1], price: p0, price2: p1 };
}
let nextId = -1;
export function applyToChart(e, s, cmd, opts) {
    const did = [];
    const refused = [];
    // Every field is checked for its type, not just its presence.
    //
    // This object is whatever came back over the wire from the model, and a
    // model that returns `{"symbol": {}}` instead of a string should get a
    // refusal, not take the chart down with a TypeError on the next line.
    // Found by fuzzing this function with junk in every field.
    const str = (v) => (typeof v === 'string' && v ? v : null);
    const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
    const ct = str(cmd.chart_type);
    if (ct) {
        const t = chartTypeOf(ct);
        if (t) {
            if (t !== e.chartType) {
                // Through React, not straight at the engine: the toolbar reads the
                // same state, and setting only the engine left the two disagreeing
                // -- the chart changed and the dropdown still named the old type,
                // until the next render put the old type back.
                opts.setChartType(t);
                did.push(t);
            }
        }
        else {
            refused.push(ct);
        }
    }
    else if (cmd.chart_type != null) {
        refused.push('chart_type');
    }
    // Symbol and interval go through React, because the socket subscription
    // and the panels hang off them. Re-setting the current one would restart
    // the feed and throw away the view, so it is a no-op when unchanged.
    const symRaw = str(cmd.symbol);
    const sym = symRaw ? symRaw.replace('/', '-') : null;
    if (sym && sym !== opts.symbol) {
        opts.setSymbol(sym);
        did.push(sym);
    }
    if (!sym && cmd.symbol != null)
        refused.push('symbol');
    const iv = str(cmd.interval);
    if (iv && iv !== opts.interval) {
        opts.setInterval(iv);
        did.push(iv);
    }
    if (!iv && cmd.interval != null)
        refused.push('interval');
    // Same reasoning as above: these arrive as JSON and may be anything.
    // A non-array here used to throw "true is not iterable" and take the
    // whole command with it, including the parts that were perfectly valid.
    const list = (v) => (Array.isArray(v) ? v.filter((x) => typeof x === 'string' && !!x) : null);
    const inds = list(cmd.indicators);
    const add = list(cmd.add);
    const rem = list(cmd.remove);
    for (const [name, raw, parsed] of [
        ['indicators', cmd.indicators, inds],
        ['add', cmd.add, add],
        ['remove', cmd.remove, rem],
    ]) {
        if (raw != null && parsed === null)
            refused.push(name);
    }
    if (inds || add || rem) {
        const set = new Set(inds ?? opts.indicators);
        for (const a of add ?? [])
            set.add(a);
        for (const r of rem ?? [])
            set.delete(r);
        const next = [...set];
        if (next.join() !== opts.indicators.join()) {
            opts.setIndicators(next);
            did.push(`${next.length} indicator${next.length === 1 ? '' : 's'}`);
        }
    }
    // Panels. A forecast asked for with no panel named still opens Horizon,
    // because the cone is drawn there and a cone nobody can see is not an
    // answer to the question that was asked.
    const h = cmd.horizon && typeof cmd.horizon === 'object' ? cmd.horizon : null;
    if (h) {
        const steps = num(h.steps);
        if (steps !== null && steps > 0)
            opts.setHorizonSteps?.(Math.round(steps));
        const model = str(h.model);
        if (model)
            opts.setHorizonModel?.(model);
    }
    const panelRaw = str(cmd.panel);
    const wantPanel = panelRaw
        ? panelOf(panelRaw)
        : h && typeof h.on === 'boolean'
            ? (h.on ? 'horizon' : 'none')
            : null;
    if (wantPanel) {
        if (opts.setPanel) {
            opts.setPanel(wantPanel);
            did.push(wantPanel === 'none' ? 'closed the panel' : `opened ${wantPanel}`);
        }
        else {
            // Say so rather than nod. A page with no panels cannot honour this,
            // and an agent told "done" would report a screen that never changed.
            refused.push(`panel:${wantPanel}`);
        }
    }
    else if (cmd.panel != null) {
        refused.push(`panel:${panelRaw ?? 'not a name'}`);
    }
    if (cmd.reset) {
        e.resetView();
        did.push('reset');
    }
    else if (cmd.last_ms) {
        e.showLast(cmd.last_ms);
        did.push('zoomed');
    }
    for (const d of cmd.draw ?? []) {
        const shape = SHAPE[d.tool];
        if (!shape) {
            refused.push(d.tool);
            continue;
        }
        const at = anchors(e, s, d);
        if (!at) {
            refused.push(d.tool);
            continue;
        }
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
