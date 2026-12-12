import { Series } from '../series';
import { IndicatorSet, Spec } from '../indicators';
import {
  Anno, Cross, Geom, View, drawAnnos, drawCandles, drawFx, drawGrid,
  drawOverlays, idxToX, xToIdx,
} from './layers';

const PAD_R = 76;
const PAD_B = 24;
const VOL_FRAC = 0.16;
const OSC_FRAC = 0.2;

export interface Stats {
  fps: number;
  bars: number;
  visible: number;
  drawMs: number;
}

/**
 * One rAF loop, dirty flags, three canvases. React never touches this: the
 * data path is WebSocket -> typed array -> rAF -> canvas, and nothing else.
 */
export class ChartEngine {
  private bg: HTMLCanvasElement;
  private main: HTMLCanvasElement;
  private fx: HTMLCanvasElement;
  private bgc: CanvasRenderingContext2D;
  private mainc: CanvasRenderingContext2D;
  private fxc: CanvasRenderingContext2D;

  private g: Geom = {
    w: 0, h: 0, padR: PAD_R, padB: PAD_B, plotW: 0, plotH: 0, volH: 0, oscH: 0,
  };

  /** Indicators, computed here and nowhere else. */
  readonly inds = new IndicatorSet();
  /** What agents have drawn. Small; redrawn with the crosshair. */
  private annos: Anno[] = [];
  private v: View = { i0: 0, span: 240, pMin: 0, pMax: 1 };
  private cross: Cross = { x: 0, y: 0, on: false };

  private dirtyBg = true;
  private dirtyMain = true;
  private dirtyFx = true;
  private raf = 0;
  private dpr = 1;
  private ro?: ResizeObserver;

  private frames = 0;
  private fpsAt = performance.now();
  private lastDraw = 0;
  stats: Stats = { fps: 0, bars: 0, visible: 0, drawMs: 0 };
  onStats?: (s: Stats) => void;

  private dragging = false;
  private dragX = 0;
  private dragI0 = 0;
  private follow = true;

  constructor(
    private host: HTMLElement,
    private series: Series,
    private tfMs: number,
  ) {
    this.bg = this.mk(0);
    this.main = this.mk(1);
    this.fx = this.mk(2);
    this.bgc = this.bg.getContext('2d', { alpha: false })!;
    this.mainc = this.main.getContext('2d')!;
    this.fxc = this.fx.getContext('2d')!;

    this.ro = new ResizeObserver(() => this.resize());
    this.ro.observe(host);
    this.resize();
    this.bindInput();
    this.loop = this.loop.bind(this);
    this.raf = requestAnimationFrame(this.loop);
  }

  private mk(z: number) {
    const c = document.createElement('canvas');
    c.style.cssText = `position:absolute;inset:0;width:100%;height:100%;z-index:${z}`;
    if (z === 2) c.style.cursor = 'crosshair';
    this.host.appendChild(c);
    return c;
  }

  setTimeframe(ms: number) {
    this.tfMs = ms;
    this.resetView();
  }

  /** Changing the indicator set can change the layout, so re-measure. */
  setIndicators(specs: Spec[]) {
    this.inds.set(specs);
    this.inds.recompute(this.series, true);
    this.layout();
    this.invalidate(true);
  }

  setAnnos(list: Anno[]) {
    this.annos = list;
    this.dirtyFx = true;
  }

  addAnno(a: Anno) {
    // Replace rather than append when an id repeats, so a redelivered event
    // after a reconnect does not draw the same mark twice.
    const i = this.annos.findIndex((x) => x.id === a.id);
    if (i >= 0) this.annos[i] = a;
    else this.annos = [...this.annos, a];
    this.dirtyFx = true;
  }

  get annoCount() {
    return this.annos.length;
  }

  /** Snap back to the right edge showing the most recent `span` bars. */
  resetView() {
    this.v.span = Math.min(Math.max(60, this.series.len), 240);
    this.v.i0 = Math.max(0, this.series.len - this.v.span);
    this.follow = true;
    this.invalidate(true);
  }

  invalidate(full = false) {
    this.dirtyFx = true;
    if (full) { this.dirtyMain = true; this.dirtyBg = true; }
  }

  /** Called when new data arrives. */
  onData(appended: boolean) {
    if (this.follow && appended) this.v.i0 += 1;
    this.dirtyMain = true;
    this.dirtyBg = true;
    this.dirtyFx = true;
  }

  private resize() {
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
  private layout() {
    this.g.plotW = this.g.w - PAD_R;
    const inner = this.g.h - PAD_B;
    this.g.volH = Math.round(inner * VOL_FRAC);
    // One band per oscillator, but never more than 42% of the chart: the
    // price pane is the thing people came to look at.
    const panes = this.inds.oscPanes().length;
    this.g.oscH = Math.round(inner * Math.min(panes * OSC_FRAC, 0.42));
    this.g.plotH = inner - this.g.volH - this.g.oscH;
  }

  private bindInput() {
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

    el.addEventListener('pointerdown', (e) => {
      this.dragging = true;
      this.dragX = e.clientX;
      this.dragI0 = this.v.i0;
      el.setPointerCapture(e.pointerId);
      el.style.cursor = 'grabbing';
    });

    el.addEventListener('pointermove', (e) => {
      const rect = el.getBoundingClientRect();
      this.cross.x = e.clientX - rect.left;
      this.cross.y = e.clientY - rect.top;
      this.cross.on = this.cross.x < this.g.plotW;
      if (this.dragging) {
        const dx = e.clientX - this.dragX;
        this.v.i0 = this.dragI0 - (dx / this.g.plotW) * this.v.span;
        this.clampView();
        this.dirtyMain = true;
        this.dirtyBg = true;
      }
      this.dirtyFx = true;
    });

    const end = (e: PointerEvent) => {
      if (!this.dragging) return;
      this.dragging = false;
      try { el.releasePointerCapture(e.pointerId); } catch {}
      el.style.cursor = 'crosshair';
    };
    el.addEventListener('pointerup', end);
    el.addEventListener('pointercancel', end);

    el.addEventListener('pointerleave', () => {
      this.cross.on = false;
      this.dirtyFx = true;
    });

    el.addEventListener('dblclick', () => this.resetView());
  }

  private clampView() {
    const n = this.series.len;
    // allow a little empty space on the right, which is where Horizon goes
    const maxI0 = Math.max(0, n - this.v.span * 0.4);
    this.v.i0 = Math.min(Math.max(-this.v.span * 0.1, this.v.i0), maxI0);
    this.follow = this.v.i0 + this.v.span >= n - 1.5;
  }

  /** Price range from the visible slice only. */
  private autoPrice() {
    const s = this.series;
    const first = Math.max(0, Math.floor(this.v.i0));
    const last = Math.min(s.len - 1, Math.ceil(this.v.i0 + this.v.span));
    if (last < first) return;
    let lo = Infinity, hi = -Infinity;
    for (let i = first; i <= last; i++) {
      if (s.l[i] < lo) lo = s.l[i];
      if (s.h[i] > hi) hi = s.h[i];
    }
    // Price-pane indicators are part of the price scale: an EMA or a VWAP
    // that is off screen is worse than slightly compressed candles, because
    // the user cannot tell whether it is missing or just elsewhere.
    const step = Math.max(1, Math.floor((last - first + 1) / 400));
    for (const l of this.inds.lines) {
      if (l.pane !== 'price') continue;
      for (let i = first; i <= last; i += step) {
        const y = l.buf[i];
        if (!isFinite(y)) continue;
        if (y < lo) lo = y;
        if (y > hi) hi = y;
      }
    }
    if (!isFinite(lo) || !isFinite(hi)) return;
    const pad = (hi - lo) * 0.08 || hi * 0.001 || 1;
    const tMin = lo - pad;
    const tMax = hi + pad;
    // ease toward the target so the scale does not jitter on every tick
    const a = this.dirtyBg ? 0.5 : 0.25;
    this.v.pMin += (tMin - this.v.pMin) * a;
    this.v.pMax += (tMax - this.v.pMax) * a;
    if (!isFinite(this.v.pMin) || this.v.pMax - this.v.pMin < 1e-9) {
      this.v.pMin = tMin; this.v.pMax = tMax;
    }
  }

  private loop() {
    this.raf = requestAnimationFrame(this.loop);
    const s = this.series;
    if (s.len === 0) return;

    if (this.v.span < 1) this.v.span = 240;
    const before = { lo: this.v.pMin, hi: this.v.pMax };
    this.autoPrice();
    if (before.lo !== this.v.pMin || before.hi !== this.v.pMax) {
      this.dirtyBg = true;
      this.dirtyMain = true;
    }

    const t0 = performance.now();
    // No-op unless the series grew or the set changed.
    this.inds.recompute(s);
    if (this.dirtyBg) { drawGrid(this.bgc, this.g, this.v, s, this.tfMs); this.dirtyBg = false; }
    if (this.dirtyMain) {
      drawCandles(this.mainc, this.g, this.v, s);
      drawOverlays(this.mainc, this.g, this.v, s, this.inds.lines);
      this.dirtyMain = false;
    }
    if (this.dirtyFx) {
      drawFx(this.fxc, this.g, this.v, s, this.cross, this.tfMs);
      drawAnnos(this.fxc, this.g, this.v, s, this.annos, this.cross);
      this.dirtyFx = false;
    }
    const dt = performance.now() - t0;
    if (dt > 0) this.lastDraw = this.lastDraw * 0.9 + dt * 0.1;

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

  /** Benchmark hook: pan across the whole history and report worst frame. */
  destroy() {
    cancelAnimationFrame(this.raf);
    this.ro?.disconnect();
    for (const c of [this.bg, this.main, this.fx]) c.remove();
  }
}
