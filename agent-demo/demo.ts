/**
 * The agent half of the demo, without an LLM in the loop.
 *
 * Reads the chart a human is looking at, forms a view from what it read, and
 * draws that view back onto their screen. Every number it prints is one the
 * human can see; nothing here is computed locally.
 *
 *   npx tsx agent-demo/demo.ts
 *   HORIZON=https://horizon.fly.dev npx tsx agent-demo/demo.ts
 */

const BASE = (process.env.HORIZON ?? 'http://localhost:8080').replace(/\/$/, '');
const SYMBOL = process.env.SYMBOL ?? 'BTC-USD';

const get = (p: string) => fetch(BASE + p).then((r) => {
  if (!r.ok) throw new Error(`${p} -> HTTP ${r.status}`);
  return r.json();
});

async function main() {
  const { symbols } = await get('/v1/symbols');
  console.log('covering:', symbols.map((s: any) => `${s.symbol} @ ${s.price}`).join(' · '));

  // One call is enough to say what the market is doing.
  const state = await get(`/v1/chart/${SYMBOL}/state?interval=1min&lookback=1000`);
  console.log('\n' + state.narrative + '\n');

  // The evidence behind it, which is the same evidence the chart draws.
  const chart = await get(`/v1/chart/${SYMBOL}?interval=1min&limit=200&indicators=ema20,rsi14,atr14`);
  for (const ind of chart.indicators) {
    const last = [...ind.values].reverse().find((v: number | null) => v !== null);
    console.log(`  ${ind.name.padEnd(12)} ${typeof last === 'number' ? last.toFixed(4) : 'warming up'}`);
  }

  // Now write back. An agent that can only read is a reader.
  const bar = chart.candles[chart.candles.length - 1];
  const support = state.levels.find((l: any) => l.kind === 'support');

  // Ask what happens next, and — the part that matters — how often this
  // model's answer has been right. An agent that acts on a forecast should
  // be able to read its track record from the same response.
  const fc = await get(`/v1/horizon/${SYMBOL}?interval=1min&steps=60`);
  const lo = fc.quantiles.p10[fc.steps - 1];
  const hi = fc.quantiles.p90[fc.steps - 1];
  console.log(
    `\nforecast (${fc.model.kind}, ${fc.n_paths} paths over ${fc.steps} bars)\n` +
      `  80% band    ${lo.toFixed(2)} to ${hi.toFixed(2)}\n` +
      `  median      ${fc.quantiles.p50[fc.steps - 1].toFixed(2)}\n` +
      `  up from here ${(fc.terminal.prob_above_origin * 100).toFixed(0)}%`,
  );
  console.log(
    fc.calibration.n > 0
      ? `  calibration  the 80% band held ${(fc.calibration.coverage_80 * 100).toFixed(0)}% of the time ` +
          `over ${fc.calibration.n} scored forecasts (CRPS ${fc.calibration.crps_pct.toFixed(2)}% of price)`
      : '  calibration  not yet scored on this symbol and interval',
  );
  for (const d of fc.drivers) console.log(`  · ${d}`);

  // And a scenario: an agent reasoning about a level wants the conditional
  // distribution, not just the unconditional one.
  const res0 = support
    ? await fetch(`${BASE}/v1/horizon/${SYMBOL}/condition`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ interval: '1min', steps: 60, touches_below: support.price }),
      })
    : null;
  if (res0?.ok) {
    const c = await res0.json();
    const k = c.condition;
    console.log(
      `\nscenario: paths that ${k.description}\n` +
        `  probability ${(k.probability * 100).toFixed(1)}%  (${k.matched_paths} of ${k.total_paths})\n` +
        (k.distribution_available
          ? `  conditional 80% band ${c.quantiles.p10[c.steps - 1].toFixed(2)} to ${c.quantiles.p90[c.steps - 1].toFixed(2)}`
          : `  ${k.note}`),
    );
  }

  if (support) {
    const body = {
      symbol: SYMBOL,
      interval: '1min',
      shape: 'level',
      t: bar.t,
      price: support.price,
      text: `Support: ${support.touches} touches, strength ${support.strength.toFixed(2)}, ${Math.abs(support.distance_pct).toFixed(2)}% below spot.`,
      author: 'demo-agent',
      tone: 'bull',
      confidence: support.strength,
    };
    const r = await fetch(`${BASE}/v1/annotations`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    const j = await r.json();
    console.log(r.ok ? `\ndrew annotation ${j.annotation.id} — look at the chart` : `\nrefused: ${j.error}`);
  }

  // And watch. Closes only: a tick stream is of no use to something that
  // reasons once a bar.
  console.log(`\nwatching ${SYMBOL} closes (ctrl-c to stop)`);
  const res = await fetch(`${BASE}/v1/stream/${SYMBOL}?interval=1min&closes_only=true`);
  const reader = res.body!.getReader();
  const dec = new TextDecoder();
  let buf = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    const parts = buf.split('\n\n');
    buf = parts.pop() ?? '';
    for (const p of parts) {
      const ev = /^event: (.+)$/m.exec(p)?.[1];
      const data = /^data: (.+)$/m.exec(p)?.[1];
      if (!ev || !data || ev === 'hello') continue;
      const d = JSON.parse(data);
      if (ev === 'close') console.log(`  close ${new Date(d.t).toISOString()} ${d.c}`);
      if (ev === 'annotation') console.log(`  ${d.author} drew: ${d.text}`);
    }
  }
}

main().catch((e) => { console.error(e); process.exit(1); });
