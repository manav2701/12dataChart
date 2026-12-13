import { IndicatorSet } from '../indicators.js';
import { unusualBars } from '../unusual.js';
import { Cloud } from '../horizon.js';
import { drawAnnos, drawCandles, drawFx, drawGrid, drawUnusual, applyPalette, clearMain, drawHorizon, drawOverlays, xToIdx, yToPrice, } from './layers.js';
import { onTheme, readPalette } from '../theme.js';
import { idxToT, pointsNeeded } from '../drawings.js';
import { drawDrawings, hitDrawing } from './drawings.js';
import { rebuildCloudLUT } from '../horizon.js';
const PAD_R = 76;
const PAD_B = 24;
const VOL_FRAC = 0.16;
const OSC_FRAC = 0.2;
/**
 * One rAF loop, dirty flags, three canvases. React never touches this: the
 * data path is WebSocket -> typed array -> rAF -> canvas, and nothing else.
 */
export class ChartEngine {
    host;
    series;
    tfMs;
    bg;
    main;
    fx;
    bgc;
    mainc;
    fxc;
    g = {
        w: 0, h: 0, padR: PAD_R, padB: PAD_B, plotW: 0, plotH: 0, volH: 0, oscH: 0,
    };
    /** Indicators, computed here and nowhere else. */
    inds = new IndicatorSet();
    /** What agents have drawn. Small; redrawn with the crosshair. */
    annos = [];
    /** The forward forecast, and the crossfading density grid behind it. */
    fc = null;
    cloud = null;
    /** Bars of empty space to hold open to the right, for the forecast. */
    forward = 0;
    ghosts = false;
    v = { i0: 0, span: 240, pMin: 0, pMax: 1 };
    /**
     * Take the next price range outright instead of easing into it.
     *
     * Easing is right for a live tick, where a jumping axis is a distraction.
     * It is wrong for the first paint and for a jump to a new symbol or
     * timeframe, where there is no previous range to ease FROM: the scale
     * then crawls up from zero over a dozen frames and the candles sit off
     * the top of the canvas until it arrives. On a throttled tab -- a
     * background window, a slow phone -- that is seconds of blank chart.
     * The brief calls this a layout jump, and it is.
     */
    snapPrice = true;
    type = 'candlestick';
    cross = { x: 0, y: 0, on: false };
    dirtyBg = true;
    dirtyMain = true;
    dirtyFx = true;
    raf = 0;
    dpr = 1;
    ro;
    offTheme;
    frames = 0;
    fpsAt = performance.now();
    lastDraw = 0;
    stats = { fps: 0, bars: 0, visible: 0, drawMs: 0 };
    onStats;
    /**
     * The bar under the cursor, or null when the cursor has left the
     * plot. Fired only when it changes, so a host can hang an expensive
     * readout off it without throttling.
     */
    onHover;
    lastHover = null;
    /** Mark bars that are unusual for their time of day. Off by default. */
    markUnusual = false;
    unusualHits = [];
    /** The window the marks were computed for, so they are not recomputed
     *  on every frame of a pan that has not moved a whole bar. */
    unusualFor = '';
    /** The person's own drawings, kept apart from what agents draw. */
    drawings = [];
    undoStack = [];
    tool = 'cursor';
    /** A two-point drawing waiting for its second point. */
    draft = null;
    draftFrom = { x: 0, y: 0 };
    drewAt = 0;
    /** The list changed, so the host can store it. */
    onDrawings;
    /** One drawing was just completed. */
    onDrawn;
    dragging = false;
    dragX = 0;
    dragI0 = 0;
    follow = true;
    constructor(host, series, tfMs) {
        this.host = host;
        this.series = series;
        this.tfMs = tfMs;
        this.bg = this.mk(0);
        this.main = this.mk(1);
        this.fx = this.mk(2);
        this.bgc = this.bg.getContext('2d', { alpha: false });
        this.mainc = this.main.getContext('2d');
        this.fxc = this.fx.getContext('2d');
        this.ro = new ResizeObserver(() => this.resize());
        this.ro.observe(host);
        // Take the palette the stylesheet currently has, then follow it. The
        // canvas cannot inherit a CSS variable the way a div can, so this is
        // the join between the two halves of the theme.
        applyPalette(readPalette());
        this.offTheme = onTheme((pal) => {
            applyPalette(pal);
            rebuildCloudLUT(pal);
            // Every layer holds baked colours, including the cached cloud bitmap.
            this.cloud?.repaint();
            this.dirtyBg = this.dirtyMain = this.dirtyFx = true;
        });
        this.resize();
        this.bindInput();
        this.loop = this.loop.bind(this);
        this.raf = requestAnimationFrame(this.loop);
    }
    mk(z) {
        const c = document.createElement('canvas');
        // touch-action:none is what stops the browser claiming a drag as a
        // page scroll or a pinch as a page zoom before we ever see it.
        c.style.cssText =
            `position:absolute;inset:0;width:100%;height:100%;z-index:${z};touch-action:none`;
        if (z === 2)
            c.style.cursor = 'crosshair';
        this.host.appendChild(c);
        return c;
    }
    setChartType(t) {
        if (this.type === t)
            return;
        this.type = t;
        this.invalidate(true);
    }
    /** Bar indices currently on screen, clamped to what the series holds. */
    visibleRange() {
        const first = Math.max(0, Math.floor(this.v.i0));
        const last = Math.min(Math.max(0, this.series.len - 1), Math.ceil(this.v.i0 + this.v.span));
        return { first, last: Math.max(first, last) };
    }
    get chartType() {
        return this.type;
    }
    setTimeframe(ms) {
        this.snapPrice = true;
        this.tfMs = ms;
        this.resetView();
    }
    /** Changing the indicator set can change the layout, so re-measure. */
    setIndicators(specs) {
        this.inds.set(specs);
        this.inds.recompute(this.series, true);
        this.layout();
        this.invalidate(true);
    }
    /**
     * A new forecast. The cloud crossfades from the previous grid over 300ms,
     * which is what makes it breathe rather than snap.
     */
    setForecast(f) {
        const was = this.forward;
        this.forward = f ? f.steps : 0;
        // Turning Horizon on (or changing its length) changes how much of the
        // chart is the future, so re-frame — but only while following the live
        // edge, never while the user is reading some older stretch.
        if (this.follow && was !== this.forward) {
            this.v.i0 = Math.max(0, this.series.len - this.v.span + this.room());
            this.dirtyBg = true;
        }
        this.fc = f;
        if (f?.density) {
            if (!this.cloud)
                this.cloud = new Cloud();
            this.cloud.push(f.density);
        }
        else if (!f) {
            this.cloud = null;
        }
        this.dirtyMain = true;
    }
    get forecast() {
        return this.fc;
    }
    /** Show individual simulated paths through the cloud. */
    setGhosts(on) {
        if (this.ghosts === on)
            return;
        this.ghosts = on;
        this.dirtyMain = true;
    }
    setAnnos(list) {
        this.annos = list;
        this.dirtyFx = true;
    }
    addAnno(a) {
        // Replace rather than append when an id repeats, so a redelivered event
        // after a reconnect does not draw the same mark twice.
        const i = this.annos.findIndex((x) => x.id === a.id);
        if (i >= 0)
            this.annos[i] = a;
        else
            this.annos = [...this.annos, a];
        this.dirtyFx = true;
    }
    get annoCount() {
        return this.annos.length;
    }
    setTool(t) {
        this.tool = t;
        this.draft = null;
        this.fx.style.cursor = t === 'eraser' ? 'pointer' : 'crosshair';
        this.dirtyFx = true;
    }
    /** Swap in another list, e.g. on a symbol change. Not undoable. */
    setDrawings(list) {
        this.drawings = list;
        this.undoStack = [];
        this.draft = null;
        this.dirtyFx = true;
    }
    commitDrawings(next) {
        this.undoStack.push(this.drawings);
        if (this.undoStack.length > 50)
            this.undoStack.shift();
        this.drawings = next;
        this.dirtyFx = true;
        this.onDrawings?.(next);
    }
    undoDrawing() {
        const prev = this.undoStack.pop();
        if (!prev)
            return;
        this.drawings = prev;
        this.draft = null;
        this.dirtyFx = true;
        this.onDrawings?.(prev);
    }
    clearDrawings() {
        this.draft = null;
        if (this.drawings.length)
            this.commitDrawings([]);
        this.dirtyFx = true;
    }
    setDrawingText(id, text) {
        this.commitDrawings(this.drawings.map((d) => (d.id === id ? { ...d, text } : d)));
    }
    /** The bar and price under a pixel, snapped to the bar. */
    pointAt(x, y) {
        const i = Math.round(xToIdx(Math.min(x, this.g.plotW), this.g, this.v));
        const py = Math.min(Math.max(y, 0), this.g.plotH);
        return { t: idxToT(i, this.series, this.tfMs), p: yToPrice(py, this.g, this.v) };
    }
    finish(d) {
        this.draft = null;
        this.drewAt = performance.now();
        this.commitDrawings([...this.drawings, d]);
        this.onDrawn?.(d);
    }
    /** A press with a drawing tool in hand. */
    toolDown(x, y) {
        if (this.series.len === 0 || x > this.g.plotW)
            return;
        if (this.tool === 'eraser') {
            const hit = hitDrawing(this.drawings, x, y, this.g, this.v, this.series, this.tfMs);
            if (hit)
                this.commitDrawings(this.drawings.filter((d) => d !== hit));
            return;
        }
        if (this.tool === 'cursor')
            return;
        const pt = this.pointAt(x, y);
        if (this.draft) {
            this.finish({ ...this.draft, b: pt });
            return;
        }
        const d = { id: Date.now(), kind: this.tool, a: pt, b: pt };
        if (pointsNeeded(this.tool) === 1) {
            this.finish(d);
            return;
        }
        this.draft = d;
        this.draftFrom = { x, y };
        this.dirtyFx = true;
    }
    /** Snap back to the right edge showing the most recent `span` bars. */
    resetView() {
        this.snapPrice = true;
        this.v.span = Math.min(Math.max(60, this.series.len), 240);
        this.v.i0 = Math.max(0, this.series.len - this.v.span + this.room());
        this.follow = true;
        this.invalidate(true);
    }
    /**
     * Show the most recent `ms` of history.
     *
     * The caller asks in time because that is how people think — "the last
     * two hours" — while the view is indexed in bars, because that is how
     * the renderer thinks. Converting here keeps both honest: a gap in the
     * data means two hours is fewer than 120 one-minute bars, and a binary
     * search over the timestamps gets that right where arithmetic would not.
     */
    showLast(ms) {
        const s = this.series;
        if (s.len === 0 || !(ms > 0))
            return;
        const end = s.t[s.len - 1];
        const i0 = Math.max(0, s.indexAt(end - ms));
        this.v.span = Math.max(20, s.len - i0);
        this.v.i0 = Math.max(0, s.len - this.v.span + this.room());
        this.follow = true;
        this.invalidate(true);
    }
    /** An absolute window, both ends in epoch milliseconds. */
    showRange(from, to) {
        const s = this.series;
        if (s.len === 0)
            return;
        const a = Math.max(0, s.indexAt(Math.min(from, to)));
        const b = Math.min(s.len - 1, s.indexAt(Math.max(from, to)));
        if (b <= a)
            return;
        this.v.span = Math.max(20, b - a + 1);
        this.v.i0 = a;
        this.follow = false;
        this.clampView();
        this.invalidate(true);
    }
    /**
     * How much empty space to keep to the right of the last candle.
     *
     * A forecast drawn past the right edge is a forecast nobody sees, so the
     * viewport has to make room for it. Capped at a third of the span: the
     * past is still the subject of the chart.
     */
    room() {
        if (!this.forward)
            return 0;
        return Math.min(this.forward, this.v.span * 0.33);
    }
    invalidate(full = false) {
        this.dirtyFx = true;
        if (full) {
            this.dirtyMain = true;
            this.dirtyBg = true;
        }
    }
    /** Called when new data arrives. */
    onData(appended) {
        if (this.follow && appended)
            this.v.i0 += 1;
        this.dirtyMain = true;
        this.dirtyBg = true;
        this.dirtyFx = true;
    }
    resize() {
        const r = this.host.getBoundingClientRect();
        this.dpr = Math.min(window.devicePixelRatio || 1, 2);
        const w = Math.max(320, Math.floor(r.width));
        const h = Math.max(240, Math.floor(r.height));
        for (const c of [this.bg, this.main, this.fx]) {
            c.width = Math.floor(w * this.dpr);
            c.height = Math.floor(h * this.dpr);
        }
        for (const ctx of [this.bgc, this.mainc, this.fxc]) {
            ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
        }
        this.g.w = w;
        this.g.h = h;
        this.layout();
        this.invalidate(true);
    }
    /** Split the height between price, volume and the oscillator pane. */
    layout() {
        this.g.plotW = this.g.w - PAD_R;
        const inner = this.g.h - PAD_B;
        this.g.volH = Math.round(inner * VOL_FRAC);
        // One band per oscillator, but never more than 42% of the chart: the
        // price pane is the thing people came to look at.
        const panes = this.inds.oscPanes().length;
        this.g.oscH = Math.round(inner * Math.min(panes * OSC_FRAC, 0.42));
        this.g.plotH = inner - this.g.volH - this.g.oscH;
    }
    bindInput() {
        const el = this.fx;
        el.addEventListener('wheel', (e) => {
            e.preventDefault();
            const rect = el.getBoundingClientRect();
            const x = e.clientX - rect.left;
            const anchor = xToIdx(x, this.g, this.v);
            const k = Math.exp(e.deltaY * 0.0015);
            const span = Math.min(Math.max(20, this.v.span * k), Math.max(60, this.series.len));
            // keep the bar under the cursor pinned
            this.v.i0 = anchor - ((anchor - this.v.i0) * span) / this.v.span;
            this.v.span = span;
            this.clampView();
            this.invalidate(true);
        }, { passive: false });
        // Touch. Pointer events give us one-finger pan for free, but a second
        // finger has to be tracked by hand: the browser's own pinch would zoom
        // the page, which on a chart is never what the finger meant. Hence
        // touch-action: none on the canvas and the bookkeeping below.
        const live = new Map();
        let pinch = 0;
        let pinchSpan = 0;
        let pinchAnchor = 0;
        const spread = () => {
            const [a, b] = [...live.values()];
            return Math.hypot(a.x - b.x, a.y - b.y);
        };
        const midpoint = () => {
            const [a, b] = [...live.values()];
            return (a.x + b.x) / 2;
        };
        el.addEventListener('pointerdown', (e) => {
            live.set(e.pointerId, { x: e.clientX, y: e.clientY });
            el.setPointerCapture(e.pointerId);
            if (live.size === 1 && this.tool !== 'cursor') {
                const rect = el.getBoundingClientRect();
                if (e.button === 0)
                    this.toolDown(e.clientX - rect.left, e.clientY - rect.top);
                return;
            }
            if (live.size === 2) {
                // A second finger is a zoom, not a second point.
                this.draft = null;
                this.dirtyFx = true;
                // A pinch starting cancels the pan the first finger began, or the
                // chart lurches sideways as the fingers spread.
                this.dragging = false;
                pinch = spread();
                pinchSpan = this.v.span;
                const rect = el.getBoundingClientRect();
                pinchAnchor = xToIdx(midpoint() - rect.left, this.g, this.v);
                return;
            }
            if (live.size > 2)
                return;
            this.dragging = true;
            this.dragX = e.clientX;
            this.dragI0 = this.v.i0;
            el.style.cursor = 'grabbing';
        });
        el.addEventListener('pointermove', (e) => {
            if (live.has(e.pointerId))
                live.set(e.pointerId, { x: e.clientX, y: e.clientY });
            if (live.size === 2 && pinch > 0) {
                const now = spread();
                if (now > 0) {
                    const span = Math.min(Math.max(20, (pinchSpan * pinch) / now), Math.max(60, this.series.len));
                    // Keep the bar between the fingers where it is, so the chart
                    // zooms around the gesture rather than around its own edge.
                    const rect = el.getBoundingClientRect();
                    const mid = midpoint() - rect.left;
                    const frac = this.g.plotW > 0 ? mid / this.g.plotW : 0.5;
                    this.v.i0 = pinchAnchor - frac * span;
                    this.v.span = span;
                    this.clampView();
                    this.invalidate(true);
                }
                return;
            }
            const rect = el.getBoundingClientRect();
            this.cross.x = e.clientX - rect.left;
            this.cross.y = e.clientY - rect.top;
            this.cross.on = this.cross.x < this.g.plotW;
            this.reportHover();
            if (this.draft)
                this.draft = { ...this.draft, b: this.pointAt(this.cross.x, this.cross.y) };
            if (this.dragging) {
                const dx = e.clientX - this.dragX;
                this.v.i0 = this.dragI0 - (dx / this.g.plotW) * this.v.span;
                this.clampView();
                this.dirtyMain = true;
                this.dirtyBg = true;
            }
            this.dirtyFx = true;
        });
        const end = (e) => {
            live.delete(e.pointerId);
            try {
                el.releasePointerCapture(e.pointerId);
            }
            catch { }
            if (live.size < 2)
                pinch = 0;
            // Lifting one finger of a pinch should not start a pan from a stale
            // origin, so the surviving finger re-anchors.
            if (live.size === 1) {
                const [only] = [...live.values()];
                this.dragging = true;
                this.dragX = only.x;
                this.dragI0 = this.v.i0;
                return;
            }
            if (!this.dragging)
                return;
            this.dragging = false;
            el.style.cursor = 'crosshair';
        };
        // Press, drag, release draws in one gesture. A press released where it
        // started leaves the draft waiting for a second click.
        el.addEventListener('pointerup', (e) => {
            if (this.draft) {
                const rect = el.getBoundingClientRect();
                const x = e.clientX - rect.left;
                const y = e.clientY - rect.top;
                if (Math.hypot(x - this.draftFrom.x, y - this.draftFrom.y) > 6) {
                    this.finish({ ...this.draft, b: this.pointAt(x, y) });
                }
            }
            end(e);
        });
        el.addEventListener('pointercancel', (e) => {
            this.draft = null;
            this.dirtyFx = true;
            end(e);
        });
        el.addEventListener('pointerleave', () => {
            this.cross.on = false;
            this.dirtyFx = true;
            this.reportHover();
        });
        el.addEventListener('dblclick', () => {
            // Two quick clicks that placed a drawing are not a request to reset.
            if (this.tool !== 'cursor' || performance.now() - this.drewAt < 600)
                return;
            this.resetView();
        });
    }
    clampView() {
        const n = this.series.len;
        // Empty space on the right is where Horizon goes. Allow panning a little
        // past the end of the forecast too, so the far edge of the cone can be
        // brought fully into view.
        const maxI0 = Math.max(0, n - this.v.span * 0.4 + this.room());
        this.v.i0 = Math.min(Math.max(-this.v.span * 0.1, this.v.i0), maxI0);
        // "Following" means the live edge is on screen, which with a forecast
        // open means the right edge has reached at least the last candle.
        this.follow = this.v.i0 + this.v.span >= n - 1.5;
    }
    /** Price range from the visible slice only. */
    autoPrice() {
        const s = this.series;
        const first = Math.max(0, Math.floor(this.v.i0));
        const last = Math.min(s.len - 1, Math.ceil(this.v.i0 + this.v.span));
        if (last < first)
            return;
        let lo = Infinity, hi = -Infinity;
        for (let i = first; i <= last; i++) {
            if (s.l[i] < lo)
                lo = s.l[i];
            if (s.h[i] > hi)
                hi = s.h[i];
        }
        // Price-pane indicators are part of the price scale: an EMA or a VWAP
        // that is off screen is worse than slightly compressed candles, because
        // the user cannot tell whether it is missing or just elsewhere.
        const step = Math.max(1, Math.floor((last - first + 1) / 400));
        for (const l of this.inds.lines) {
            if (l.pane !== 'price')
                continue;
            for (let i = first; i <= last; i += step) {
                const y = l.buf[i];
                if (!isFinite(y))
                    continue;
                if (y < lo)
                    lo = y;
                if (y > hi)
                    hi = y;
            }
        }
        // The forward cone is part of what is on screen. Without this the cloud
        // is clipped the moment volatility widens it past the candles' own
        // range, which is exactly when it is worth looking at. Only the visible
        // part of it counts, so panning away from the cone releases the scale.
        const fc = this.fc;
        if (fc?.quantiles?.p10?.length) {
            const anchor = s.len - 1;
            const vis = Math.min(fc.steps, Math.max(0, Math.ceil(this.v.i0 + this.v.span) - anchor));
            for (let k = 0; k < vis; k++) {
                const a = fc.quantiles.p10[k];
                const b = fc.quantiles.p90[k];
                if (a < lo)
                    lo = a;
                if (b > hi)
                    hi = b;
            }
        }
        if (!isFinite(lo) || !isFinite(hi))
            return;
        const pad = (hi - lo) * 0.08 || hi * 0.001 || 1;
        const tMin = lo - pad;
        const tMax = hi + pad;
        if (this.snapPrice) {
            this.snapPrice = false;
            this.v.pMin = tMin;
            this.v.pMax = tMax;
            return;
        }
        // ease toward the target so the scale does not jitter on every tick
        const a = this.dirtyBg ? 0.5 : 0.25;
        this.v.pMin += (tMin - this.v.pMin) * a;
        this.v.pMax += (tMax - this.v.pMax) * a;
        if (!isFinite(this.v.pMin) || this.v.pMax - this.v.pMin < 1e-9) {
            this.v.pMin = tMin;
            this.v.pMax = tMax;
        }
    }
    loop() {
        this.raf = requestAnimationFrame(this.loop);
        const s = this.series;
        if (s.len === 0)
            return;
        if (this.v.span < 1)
            this.v.span = 240;
        const t0 = performance.now();
        // Before the scale, not after. The price scale takes the indicators
        // into account, so computing it against last frame's buffers scales
        // the chart to numbers that are about to be replaced. Harmless while
        // a chart sits on one symbol, and badly wrong the frame after a
        // switch: ETH candles scaled to a leftover BTC moving average, with
        // the real series flattened against the bottom of the canvas.
        this.inds.recompute(s);
        const before = { lo: this.v.pMin, hi: this.v.pMax };
        this.autoPrice();
        if (before.lo !== this.v.pMin || before.hi !== this.v.pMax) {
            this.dirtyBg = true;
            this.dirtyMain = true;
            // Drawings are pinned to prices, so they move with the scale.
            this.dirtyFx = true;
        }
        if (this.dirtyBg) {
            drawGrid(this.bgc, this.g, this.v, s, this.tfMs);
            this.dirtyBg = false;
        }
        // The crossfade has to keep painting for its own 300ms even when no
        // data arrived, or the cloud freezes halfway through the blend.
        if (this.cloud?.animating)
            this.dirtyMain = true;
        if (this.dirtyMain) {
            clearMain(this.mainc, this.g);
            // The cone goes down first, under the candles.
            //
            // For a live forecast the order is invisible — the cone sits in empty
            // space to the right of the last bar and overlaps nothing. For a
            // hindcast it is the whole point: the cone is anchored in the past and
            // the bars it is being judged against are drawn inside it. On top, it
            // hid them, which left the one view in the product that can actually
            // be checked showing nothing to check.
            drawHorizon(this.mainc, this.g, this.v, s, this.fc, this.cloud, this.ghosts);
            drawCandles(this.mainc, this.g, this.v, s, this.type);
            if (this.markUnusual) {
                const { first, last } = this.visibleRange();
                this.refreshUnusual(first, last);
                drawUnusual(this.mainc, this.g, this.v, s, this.unusualHits);
            }
            drawOverlays(this.mainc, this.g, this.v, s, this.inds.lines);
            this.dirtyMain = false;
        }
        if (this.dirtyFx) {
            drawFx(this.fxc, this.g, this.v, s, this.cross, this.tfMs);
            drawDrawings(this.fxc, this.g, this.v, s, this.tfMs, this.drawings, this.draft);
            drawAnnos(this.fxc, this.g, this.v, s, this.annos, this.cross);
            this.dirtyFx = false;
        }
        const dt = performance.now() - t0;
        if (dt > 0)
            this.lastDraw = this.lastDraw * 0.9 + dt * 0.1;
        this.frames++;
        const now = performance.now();
        if (now - this.fpsAt >= 500) {
            this.stats = {
                fps: Math.round((this.frames * 1000) / (now - this.fpsAt)),
                bars: s.len,
                visible: Math.min(s.len, Math.round(this.v.span)),
                drawMs: Math.round(this.lastDraw * 100) / 100,
            };
            this.frames = 0;
            this.fpsAt = now;
            this.onStats?.(this.stats);
        }
    }
    setMarkUnusual(on) {
        this.markUnusual = on;
        this.unusualFor = '';
        this.dirtyMain = true;
    }
    get marksUnusual() {
        return this.markUnusual;
    }
    /**
     * Pick the unusual bars, but only when the window has actually moved.
     *
     * The selection walks up to sixty days back per visible bar. That is
     * a few thousand reads -- nothing once, and far too much sixty times
     * a second, so it is keyed on the window and the series length.
     */
    refreshUnusual(first, last) {
        if (!this.markUnusual) {
            if (this.unusualHits.length)
                this.unusualHits = [];
            return;
        }
        const key = `${first}:${last}:${this.series.len}:${this.tfMs}`;
        if (key === this.unusualFor)
            return;
        this.unusualFor = key;
        this.unusualHits = unusualBars(this.series, first, last + 1, this.tfMs);
    }
    /**
     * Tell the host which bar the cursor is over, when it changes.
     *
     * Rounded to a bar index rather than passed as a pixel, because the
     * host is asking a question about a bar and should not have to know
     * how the view maps to the screen -- that knowledge belongs here.
     */
    reportHover() {
        if (!this.onHover)
            return;
        let idx = null;
        if (this.cross.on) {
            const i = Math.round(xToIdx(this.cross.x, this.g, this.v));
            if (i >= 0 && i < this.series.len)
                idx = i;
        }
        if (idx !== this.lastHover) {
            this.lastHover = idx;
            this.onHover(idx);
        }
    }
    /** Benchmark hook: pan across the whole history and report worst frame. */
    destroy() {
        cancelAnimationFrame(this.raf);
        this.ro?.disconnect();
        this.offTheme?.();
        for (const c of [this.bg, this.main, this.fx])
            c.remove();
    }
}
