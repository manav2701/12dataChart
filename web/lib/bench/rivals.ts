/**
 * The other charting libraries, measured on our data, in your browser.
 *
 * Every one of these is a library the brief forbids us from shipping,
 * and none of them is shipped. They are fetched from a CDN at the
 * moment you press Run and dropped when the page closes:
 * `web/package.json` still lists exactly `next`, `react` and
 * `react-dom`, and nothing here is imported anywhere the application
 * can reach. The import below goes through `new Function` for that
 * reason -- a bare `import()` of a literal URL is something a bundler
 * will happily try to resolve and inline at build time, and then the
 * claim on the front page would quietly stop being true.
 *
 * On fairness, because a benchmark that flatters its author is worth
 * nothing:
 *
 *  - Every engine gets the same bars, the same container size and the
 *    same viewport, and they run one at a time so they are not fighting
 *    for the processor.
 *  - Libraries that have no candlestick primitive (uPlot, Chart.js,
 *    dygraphs) are run as line charts and labelled as line charts, and
 *    OUR engine is run as a line chart too in that group. Comparing our
 *    candles against their lines would be measuring the shape, not the
 *    library.
 *  - "Library ms" is download and parse. It is the one number a CDN
 *    makes unfair in our favour, since our renderer is already on the
 *    page -- so it is reported separately and never folded into the
 *    total.
 *  - Where a library simply cannot take the input -- a hundred thousand
 *    candles is past what some of them will attempt in a reasonable
 *    time -- the run is abandoned on a timer and the row says so
 *    instead of being dropped.
 */

export type Kind = 'candles' | 'line';

export interface Bars {
  t: Float64Array;
  o: Float64Array;
  h: Float64Array;
  l: Float64Array;
  c: Float64Array;
  len: number;
}

export interface Rival {
  id: string;
  label: string;
  version: string;
  kind: Kind;
  /** What the thing actually is, in one line, for the table. */
  note: string;
  /** Bundle cost as the CDN serves it, for context. */
  url: string;
  load(): Promise<unknown>;
  build(host: HTMLElement, bars: Bars, mod: unknown): Promise<Handle>;
}

export interface Handle {
  /** Move the viewport to [from, to) in bar indices. */
  pan(from: number, to: number): void;
  destroy(): void;
}

/**
 * Import a URL at runtime, out of the bundler's sight.
 *
 * Turbopack and webpack both statically analyse `import('literal')` and
 * will pull the module into the build. Going through `new Function`
 * leaves nothing for them to analyse, which is the whole point: these
 * libraries must not end up in anything we ship.
 */
const cdn: (u: string) => Promise<any> = new Function(
  'u',
  'return import(/* webpackIgnore: true */ u)',
) as never;

/** Bars as the object-per-point APIs want them. Counted in build time,
 *  deliberately: it is work their shape requires and ours does not. */
function toObjects(b: Bars, kind: Kind) {
  const out = new Array(b.len);
  for (let i = 0; i < b.len; i++) {
    out[i] =
      kind === 'candles'
        ? { time: b.t[i] / 1000, open: b.o[i], high: b.h[i], low: b.l[i], close: b.c[i] }
        : { x: b.t[i], y: b.c[i] };
  }
  return out;
}

export const RIVALS: Rival[] = [
  {
    id: 'lightweight',
    label: 'Lightweight Charts',
    version: '4.2.3',
    kind: 'candles',
    note: "TradingView's own. The closest thing to a direct competitor.",
    url: 'https://esm.sh/lightweight-charts@4.2.3',
    load: () => cdn('https://esm.sh/lightweight-charts@4.2.3'),
    async build(host, bars, mod: any) {
      const chart = mod.createChart(host, {
        width: host.clientWidth,
        height: host.clientHeight,
        layout: { background: { color: '#0a0c12' }, textColor: '#9aa3b5' },
        grid: { vertLines: { color: '#19202c' }, horzLines: { color: '#19202c' } },
        timeScale: { timeVisible: true },
      });
      const s = chart.addCandlestickSeries({ upColor: '#26a96c', downColor: '#e5484d' });
      s.setData(toObjects(bars, 'candles'));
      return {
        pan: (from, to) =>
          chart.timeScale().setVisibleLogicalRange({ from, to }),
        destroy: () => chart.remove(),
      };
    },
  },
  {
    id: 'echarts',
    label: 'ECharts',
    version: '5.5.1',
    kind: 'candles',
    note: 'A general charting library configured to look like a candle chart.',
    url: 'https://esm.sh/echarts@5.5.1',
    load: () => cdn('https://esm.sh/echarts@5.5.1'),
    async build(host, bars, mod: any) {
      const chart = mod.init(host, null, { renderer: 'canvas' });
      // ECharts wants [open, close, low, high] per row, plus a parallel
      // category axis. Both arrays are built here because both are work
      // its API requires.
      const rows = new Array(bars.len);
      const cats = new Array(bars.len);
      for (let i = 0; i < bars.len; i++) {
        rows[i] = [bars.o[i], bars.c[i], bars.l[i], bars.h[i]];
        cats[i] = bars.t[i];
      }
      chart.setOption({
        animation: false,
        backgroundColor: '#0a0c12',
        xAxis: { type: 'category', data: cats },
        yAxis: { scale: true },
        dataZoom: [{ type: 'inside', start: 98, end: 100 }],
        series: [{ type: 'candlestick', data: rows, large: true, largeThreshold: 400 }],
      });
      return {
        pan: (from, to) => {
          const a = (from / bars.len) * 100;
          const b = (to / bars.len) * 100;
          chart.dispatchAction({ type: 'dataZoom', start: a, end: b });
        },
        destroy: () => chart.dispose(),
      };
    },
  },
  {
    id: 'uplot',
    label: 'uPlot',
    version: '1.6.31',
    kind: 'line',
    note: 'The fast one. Small and quick, but a line plotter with no OHLC primitive.',
    url: 'https://esm.sh/uplot@1.6.31',
    load: () => cdn('https://esm.sh/uplot@1.6.31'),
    async build(host, bars, mod: any) {
      const U = mod.default ?? mod;
      // uPlot takes columnar data, which is the same shape we hold, so
      // this costs nothing -- and that is a point in its favour worth
      // letting it have.
      const xs = new Float64Array(bars.len);
      for (let i = 0; i < bars.len; i++) xs[i] = bars.t[i] / 1000;
      const u = new U(
        {
          width: host.clientWidth,
          height: host.clientHeight,
          scales: { x: { time: true } },
          series: [{}, { stroke: '#26a96c', width: 1 }],
          cursor: { show: false },
          legend: { show: false },
        },
        [xs, bars.c.subarray(0, bars.len)],
        host,
      );
      return {
        pan: (from, to) => {
          const a = Math.max(0, Math.min(bars.len - 1, Math.floor(from)));
          const b = Math.max(0, Math.min(bars.len - 1, Math.floor(to)));
          u.setScale('x', { min: bars.t[a] / 1000, max: bars.t[b] / 1000 });
        },
        destroy: () => u.destroy(),
      };
    },
  },
  {
    id: 'chartjs',
    label: 'Chart.js',
    version: '4.4.3',
    kind: 'line',
    note: 'One JavaScript object per point: the shape this project exists to avoid.',
    url: 'https://esm.sh/chart.js@4.4.3/auto',
    load: () => cdn('https://esm.sh/chart.js@4.4.3/auto'),
    async build(host, bars, mod: any) {
      const Chart = mod.default ?? mod.Chart;
      const canvas = document.createElement('canvas');
      host.append(canvas);
      const chart = new Chart(canvas, {
        type: 'line',
        data: {
          datasets: [
            {
              data: toObjects(bars, 'line'),
              borderColor: '#26a96c',
              borderWidth: 1,
              pointRadius: 0,
            },
          ],
        },
        options: {
          animation: false,
          responsive: false,
          parsing: false,
          normalized: true,
          scales: { x: { type: 'linear' }, y: {} },
          plugins: { legend: { display: false }, tooltip: { enabled: false } },
        },
      });
      return {
        pan: (from, to) => {
          const a = Math.max(0, Math.min(bars.len - 1, Math.floor(from)));
          const b = Math.max(0, Math.min(bars.len - 1, Math.floor(to)));
          chart.options.scales.x.min = bars.t[a];
          chart.options.scales.x.max = bars.t[b];
          chart.update('none');
        },
        destroy: () => chart.destroy(),
      };
    },
  },
  {
    id: 'dygraphs',
    label: 'Dygraphs',
    version: '2.2.1',
    kind: 'line',
    note: 'Built for long time series; canvas, with its own pan and zoom.',
    url: 'https://esm.sh/dygraphs@2.2.1',
    load: () => cdn('https://esm.sh/dygraphs@2.2.1'),
    async build(host, bars, mod: any) {
      const D = mod.default ?? mod;
      const rows = new Array(bars.len);
      for (let i = 0; i < bars.len; i++) rows[i] = [new Date(bars.t[i]), bars.c[i]];
      const g = new D(host, rows, {
        labels: ['t', 'price'],
        colors: ['#26a96c'],
        animatedZooms: false,
        drawPoints: false,
        width: host.clientWidth,
        height: host.clientHeight,
      });
      return {
        pan: (from, to) => {
          const a = Math.max(0, Math.min(bars.len - 1, Math.floor(from)));
          const b = Math.max(0, Math.min(bars.len - 1, Math.floor(to)));
          g.updateOptions({ dateWindow: [bars.t[a], bars.t[b]] });
        },
        destroy: () => g.destroy(),
      };
    },
  },
];

/**
 * The series every engine is given, from one seed, so a run is
 * reproducible and no engine ever sees different data from another.
 */
export function makeBars(n: number): Bars {
  const t = new Float64Array(n);
  const o = new Float64Array(n);
  const h = new Float64Array(n);
  const l = new Float64Array(n);
  const c = new Float64Array(n);
  let seed = 0x2545f491;
  const rnd = () => {
    seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5;
    return ((seed >>> 0) / 4294967296);
  };
  const start = Date.UTC(2024, 0, 1);
  let price = 45_000;
  for (let i = 0; i < n; i++) {
    const open = price;
    const drift = (rnd() - 0.5) * 60;
    const close = Math.max(1, open + drift);
    t[i] = start + i * 60_000;
    o[i] = open;
    c[i] = close;
    h[i] = Math.max(open, close) + rnd() * 20;
    l[i] = Math.min(open, close) - rnd() * 20;
    price = close;
  }
  return { t, o, h, l, c, len: n };
}
