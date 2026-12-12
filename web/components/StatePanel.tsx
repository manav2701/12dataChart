'use client';

import { StateSummary } from '../lib/agentfeed';

/**
 * The same object `/v1/chart/{sym}/state` hands an agent, rendered for a
 * human. Not a second analysis engine in the browser: one computation, two
 * readers. That is the whole claim of the product, so the panel says where
 * the numbers came from.
 */
export default function StatePanel({
  state, annos, onClear, onScenario,
}: {
  state: StateSummary | null;
  annos: number;
  onClear: () => void;
  /** Ask Horizon for the distribution conditional on reaching this level. */
  onScenario?: (price: number) => void;
}) {
  if (!state) {
    return (
      <>
        <div className="rail-sub">MARKET STATE</div>
        <p className="muted">Waiting for enough history.</p>
      </>
    );
  }

  const t = state.trend;
  const v = state.volatility;
  const dirColor =
    t.direction === 'up' ? 'var(--up)' : t.direction === 'down' ? 'var(--down)' : 'var(--dim)';

  return (
    <>
      <div className="rail-head">
        MARKET STATE
        <code>GET /v1/chart/{state.symbol.replace('/', '-')}/state</code>
      </div>

      <p className="narrative">{state.narrative}</p>

      <div className="grid">
        <Cell label="Regime" value={state.regime} />
        <Cell label="Trend" value={`${t.direction} ${t.strength.toFixed(2)}`} color={dirColor} />
        <Cell label="RSI 14" value={state.momentum_rsi14.toFixed(0)} />
        <Cell label="ATR" value={`${v.atr_pct.toFixed(2)}%`} />
        <Cell label="Vol pctile" value={`${Math.round(v.percentile * 100)}`} />
        <Cell label="Vol trend" value={v.direction} />
      </div>

      {state.changes.length > 0 && (
        <>
          <div className="rail-sub">CHANGE</div>
          <div className="grid">
            {state.changes.map((c) => (
              <Cell
                key={c.window}
                label={c.window}
                value={`${c.pct > 0 ? '+' : ''}${c.pct.toFixed(2)}%`}
                color={c.pct > 0 ? 'var(--up)' : c.pct < 0 ? 'var(--down)' : undefined}
              />
            ))}
          </div>
        </>
      )}

      {state.levels.length > 0 && (
        <>
          <div className="rail-sub">LEVELS</div>
          <table className="levels">
            <tbody>
              {state.levels.slice(0, 6).map((l, i) => (
                <tr
                  key={i}
                  className={onScenario ? 'clickable' : undefined}
                  title={onScenario ? 'Show the forecast conditional on reaching this level' : undefined}
                  onClick={() => onScenario?.(l.price)}
                >
                  <td style={{ color: l.kind === 'support' ? 'var(--up)' : 'var(--down)' }}>
                    {l.kind === 'support' ? 'S' : 'R'}
                  </td>
                  <td className="num">{fmt(l.price)}</td>
                  <td className="num muted">{l.distance_pct > 0 ? '+' : ''}{l.distance_pct.toFixed(2)}%</td>
                  <td className="num muted">{l.touches}×</td>
                  <td className="bar">
                    <i style={{ width: `${Math.round(l.strength * 100)}%` }} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      )}

      <div className="rail-sub">
        AGENT MARKS
        {annos > 0 && <button onClick={onClear}>clear</button>}
      </div>
      <p className="muted">
        {annos === 0
          ? 'None yet. An agent calling POST /v1/annotations — or the annotate tool over MCP — draws here.'
          : `${annos} on this symbol. Hover a mark to read it.`}
      </p>
    </>
  );
}

function Cell({ label, value, color }: { label: string; value: string; color?: string }) {
  return (
    <div className="cell">
      <span>{label}</span>
      <strong style={color ? { color } : undefined}>{value}</strong>
    </div>
  );
}

function fmt(x: number) {
  const a = Math.abs(x);
  const dp = a >= 1000 ? 0 : a >= 10 ? 2 : a >= 0.1 ? 4 : 6;
  return x.toLocaleString('en-US', { minimumFractionDigits: dp, maximumFractionDigits: dp });
}
