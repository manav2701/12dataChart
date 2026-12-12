/**
 * The agent half of the demo. Reads the same chart a human is looking at.
 * Phase 4 fills in /state and annotations; this is the shape it will take.
 */
const BASE = process.env.AETHER ?? 'http://localhost:8080';

async function main() {
  const symbols = await fetch(`${BASE}/v1/symbols`).then((r) => r.json());
  console.log('symbols:', symbols.symbols.map((s: any) => s.symbol).join(', '));

  const chart = await fetch(`${BASE}/v1/chart/BTC-USD?interval=1min&limit=5`).then((r) => r.json());
  console.log('meta:', chart.meta);
  console.table(chart.candles);
}

main().catch((e) => { console.error(e); process.exit(1); });
