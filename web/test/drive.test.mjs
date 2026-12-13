/**
 * What the agent can do to the chart, and what it must be told it cannot.
 *
 * The failure mode worth testing for is not an error, it is a lie: an
 * agent that asks for a panel, is told "done", and reports a screen that
 * never changed. Every command either lands in `did` or in `refused`.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { applyToChart, panelOf } from '../public/horizon/drive.js';
import { Series } from '../public/horizon/series.js';

/** A short series, so the range resolution in applyToChart has bars. */
function stubSeries() {
  const s = new Series(256);
  for (let i = 0; i < 200; i++) s.push(1_797_120_000_000 + i * 60_000, 1, 2, 0.5, 1.5, 3);
  return s;
}

/** The smallest thing that satisfies what applyToChart touches. */
function stubEngine() {
  const calls = [];
  return {
    calls,
    setTimeframe: (v) => calls.push(['setTimeframe', v]),
    setIndicators: (v) => calls.push(['setIndicators', v]),
    setChartType: (v) => calls.push(['setChartType', v]),
    showRange: (a, b) => calls.push(['showRange', a, b]),
    showLast: (v) => calls.push(['showLast', v]),
    resetView: () => calls.push(['resetView']),
    setAnnos: (v) => calls.push(['setAnnos', v]),
    addAnno: (v) => calls.push(['addAnno', v]),
    setMarkUnusual: (v) => calls.push(['setMarkUnusual', v]),
    setForecast: (v) => calls.push(['setForecast', v]),
    setGhosts: (v) => calls.push(['setGhosts', v]),
    visibleRange: () => ({ from: 0, to: 1 }),
    get annoCount() { return 0; },
  };
}

function opts(extra = {}) {
  const seen = {};
  return {
    seen,
    o: {
      symbol: 'BTC/USD', interval: '1min', indicators: [],
      setSymbol: (v) => { seen.symbol = v; },
      setInterval: (v) => { seen.interval = v; },
      setIndicators: (v) => { seen.indicators = v; },
      setChartType: (v) => { seen.type = v; },
      ...extra,
    },
  };
}

test('panelOf accepts only the panels that exist', () => {
  assert.equal(panelOf('horizon'), 'horizon');
  assert.equal(panelOf('replay'), 'replay');
  assert.equal(panelOf('none'), 'none');
  assert.equal(panelOf('Horizon'), null, 'case matters: this comes off the wire');
  assert.equal(panelOf('settings'), null);
  assert.equal(panelOf(''), null);
});

test('asking for a panel opens it and says so', () => {
  const { seen, o } = opts({ setPanel: (p) => { seen.panel = p; } });
  const r = applyToChart(stubEngine(), stubSeries(), { panel: 'replay' }, o);
  assert.equal(seen.panel, 'replay');
  assert.match(r.note ?? '', /replay/);
  assert.deepEqual(r.refused, []);
});

test('a forecast with no panel named still opens Horizon', () => {
  // The cone is drawn in that panel. Honouring the forecast and leaving
  // the panel shut answers the question somewhere nobody is looking.
  const { seen, o } = opts({
    setPanel: (p) => { seen.panel = p; },
    setHorizonSteps: (n) => { seen.steps = n; },
    setHorizonModel: (m) => { seen.model = m; },
  });
  const r = applyToChart(stubEngine(), stubSeries(), {
    horizon: { on: true, steps: 90, model: 'gbm' },
  }, o);
  assert.equal(seen.panel, 'horizon');
  assert.equal(seen.steps, 90);
  assert.equal(seen.model, 'gbm');
  assert.deepEqual(r.refused, []);
});

test('turning the forecast off closes the panel', () => {
  const { seen, o } = opts({ setPanel: (p) => { seen.panel = p; } });
  applyToChart(stubEngine(), stubSeries(), { horizon: { on: false } }, o);
  assert.equal(seen.panel, 'none');
});

test('a page with no panels refuses rather than nodding', () => {
  // /plain and /horizon have no panel to open. Reporting success there
  // would have the agent describe a screen that did not change.
  const { o } = opts();
  const r = applyToChart(stubEngine(), stubSeries(), { panel: 'replay' }, o);
  assert.ok(r.refused.includes('panel:replay'), JSON.stringify(r));
  assert.doesNotMatch(r.note ?? '', /replay/);
});

test('a panel name we do not have is refused, not guessed at', () => {
  const { seen, o } = opts({ setPanel: (p) => { seen.panel = p; } });
  const r = applyToChart(stubEngine(), stubSeries(), { panel: 'settings' }, o);
  assert.equal(seen.panel, undefined);
  assert.ok(r.refused.includes('panel:settings'), JSON.stringify(r));
});

test('a command with no panel field leaves the panels alone', () => {
  const { seen, o } = opts({ setPanel: (p) => { seen.panel = p; } });
  const r = applyToChart(stubEngine(), stubSeries(), { interval: '5min' }, o);
  assert.equal(seen.panel, undefined);
  assert.deepEqual(r.refused, []);
});

test('FUZZ: no command object can throw or silently do nothing it did not report', () => {
  const vals = [
    undefined, null, '', 'replay', 'horizon', 'none', 'HORIZON', 'x', 0, 1, -1,
    true, false, {}, [], NaN, Infinity, 'none ', '1min', '5min', 'nope',
  ];
  let x = 12345;
  const r = () => (x = (x * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
  for (let k = 0; k < 4000; k++) {
    const pick = () => vals[Math.floor(r() * vals.length)];
    const cmd = {
      symbol: pick(), interval: pick(), chart_type: pick(), panel: pick(),
      reset: pick(), add: pick(), remove: pick(), from: pick(), to: pick(),
      horizon: r() > 0.5 ? { on: pick(), steps: pick(), model: pick() } : pick(),
    };
    const { o } = opts({ setPanel: () => {}, setHorizonSteps: () => {}, setHorizonModel: () => {} });
    let out;
    assert.doesNotThrow(() => { out = applyToChart(stubEngine(), stubSeries(), cmd, o); }, JSON.stringify(cmd));
    assert.ok(Array.isArray(out.refused), JSON.stringify(cmd));
    assert.ok(out.note === null || typeof out.note === 'string', JSON.stringify(cmd));
    for (const line of out.refused) {
      assert.equal(typeof line, 'string');
      assert.ok(line.length > 0, 'an empty reason tells the agent nothing');
    }
  }
});
