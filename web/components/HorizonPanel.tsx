'use client';

import { Forecast } from '../lib/horizon';

/**
 * The Horizon readout: what the cloud says, and — the part that matters —
 * how often this model's cloud has actually been right.
 *
 * Anyone can draw a speculative cone. Showing a live, unflattering coverage
 * number next to it is the difference between a visualisation and a
 * forecast, so the number is given plainly, including when it is bad.
 */
/** 1st, 2nd, 3rd, 11th. Worth eleven lines to never print "1th". */
function ordinal(n: number): string {
  const r100 = n % 100;
  if (r100 >= 11 && r100 <= 13) return `${n}th`;
  switch (n % 10) {
    case 1: return `${n}st`;
    case 2: return `${n}nd`;
    case 3: return `${n}rd`;
    default: return `${n}th`;
  }
}

export default function HorizonPanel({
  fc, model, onModel, steps, onSteps, enabled, onToggle, ghosts, onGhosts, back, onBack,
}: {
  fc: Forecast | null;
  model: string;
  onModel: (m: string) => void;
  steps: number;
  onSteps: (n: number) => void;
  enabled: boolean;
  onToggle: () => void;
  ghosts: boolean;
  onGhosts: () => void;
  back: number | null;
  onBack: (n: number | null) => void;
}) {
  const hc = fc?.hindcast ?? null;

  // A single window is one draw, not a verdict on the model. The copy has to
  // say that, or a good window reads as proof and a bad one reads as a bug —
  // and over forty anchors this band covers almost exactly its nominal 80%.
  const hcVerdict = !hc
    ? 'none'
    : hc.coverage >= 0.75
      ? 'good'
      : hc.coverage >= 0.4
        ? 'mixed'
        : 'poor';
  const hcText = !hc
    ? ''
    : hcVerdict === 'good'
      ? 'The market stayed inside the band about as often as it should have. One window, though — the calibration figure above is the one built from many.'
      : hcVerdict === 'mixed'
        ? 'The market spent a good part of this window outside the band. Expected sometimes: one in five bars should fall outside, and they arrive in runs.'
        : 'The market left the band and did not come back. This is what a trend does to a model with no drift term — worth seeing, and the reason the calibration figure above is not 100%.';

  return (
    <>
      <div className="rail-sub">
        FORECAST
        <button onClick={onToggle} data-on={enabled}>{enabled ? 'on' : 'off'}</button>
      </div>

      {!enabled && (
        <p className="muted">
          The forward half of the chart: where price could go next, and a score for how
          often that has been right.
        </p>
      )}

      {enabled && !fc && <p className="muted">Simulating.</p>}

      {enabled && fc && (
        <>
          <div className="hz-controls">
            <select value={model} onChange={(e) => onModel(e.target.value)}>
              <option value="filtered_bootstrap">Filtered bootstrap</option>
              <option value="block_bootstrap">Raw bootstrap</option>
              <option value="gbm_ewma">GBM (normal)</option>
            </select>
            <select value={steps} onChange={(e) => onSteps(Number(e.target.value))}>
              {[30, 60, 120, 240].map((n) => (
                <option key={n} value={n}>{n} bars</option>
              ))}
            </select>
            <button
              data-on={ghosts}
              onClick={onGhosts}
              title="Draw three individual simulated paths through the cloud"
            >
              paths
            </button>
          </div>

          {/* Everything else here asks to be believed. This is the part you
              can check: stand in the past, forecast forward, and look at
              what actually happened inside the cone. */}
          <div className="hind">
            <button
              data-on={back != null}
              onClick={() => onBack(back == null ? steps : null)}
            >
              {back == null ? 'Test it on the past' : 'Back to live'}
            </button>
            {back != null && (
              <select value={back} onChange={(e) => onBack(Number(e.target.value))}>
                {[steps, steps * 2, steps * 5, steps * 10].map((n) => (
                  <option key={n} value={n}>{n} bars ago</option>
                ))}
              </select>
            )}
          </div>

          {hc && (
            <div className="score" data-verdict={hcVerdict}>
              <p>
                Forecast made <b>{hc.back} bars ago</b>, using nothing after
                that point.
              </p>
              <div className="grid2">
                <div>
                  <span>{(hc.coverage * 100).toFixed(0)}%</span>
                  <label>of {hc.scored} bars inside the 80% band</label>
                </div>
                <div>
                  <span>
                    {hc.landed_at_percentile == null
                      ? '—'
                      : `${ordinal(hc.landed_at_percentile)}`}
                  </span>
                  <label>percentile the close landed at</label>
                </div>
              </div>
              <p className="verdict">{hcText}</p>
            </div>
          )}

          {fc.condition && (
            <p className="hz-cond" data-thin={!fc.condition.distribution_available}>
              <strong>{pct(fc.condition.probability)}</strong> of paths {fc.condition.description}.{' '}
              {fc.condition.distribution_available
                ? `The cloud now shows only the ${fc.condition.matched_paths.toLocaleString()} that do.`
                : `Only ${fc.condition.matched_paths} of ${fc.condition.total_paths.toLocaleString()} — too few to redraw the cloud from, so it is left unconditional.`}
            </p>
          )}

          <div className="grid">
            <Cell
              label={`In ${fc.steps} bars`}
              value={`${fmt(fc.quantiles.p10[fc.steps - 1])} – ${fmt(fc.quantiles.p90[fc.steps - 1])}`}
              sub="80% of outcomes"
            />
            <Cell
              label="Finish higher"
              value={`${Math.round(fc.terminal.prob_above_origin * 100)}%`}
              color={
                fc.terminal.prob_above_origin > 0.55
                  ? 'var(--up)'
                  : fc.terminal.prob_above_origin < 0.45
                    ? 'var(--down)'
                    : undefined
              }
            />
            <Cell label="Median" value={fmt(fc.quantiles.p50[fc.steps - 1])} />
            <Cell
              label="Spread"
              value={`${((fc.terminal.sd / fc.origin) * 100).toFixed(2)}%`}
              sub="of price"
            />
          </div>

          <div className="rail-sub">CALIBRATION</div>
          {fc.calibration.n > 0 ? (
            <>
              <div className="cov">
                <div className="cov-bar">
                  <i style={{ width: `${Math.min(100, fc.calibration.coverage_80 * 100)}%` }} />
                  <b style={{ left: '80%' }} />
                </div>
                <div className="cov-row">
                  <strong>{(fc.calibration.coverage_80 * 100).toFixed(0)}%</strong>
                  <span>of realised prices landed inside the 80% band</span>
                </div>
              </div>
              <p className="muted">
                {verdict(fc.calibration.coverage_80)} Over {fc.calibration.n} scored forecasts
                {fc.calibration.pending > 0 && `, ${fc.calibration.pending} still open`}. Mean
                CRPS {fc.calibration.crps_pct.toFixed(3)}% of price; median off by{' '}
                {fc.calibration.median_error_pct.toFixed(2)}%.
              </p>
            </>
          ) : (
            <p className="muted">No scored forecasts yet on this symbol and interval.</p>
          )}

          <div className="rail-sub">WHY THIS SHAPE</div>
          <ul className="drivers">
            {fc.drivers.map((d, i) => (
              <li key={i}>{d}</li>
            ))}
          </ul>
          <p className="muted small">{fc.model.description}</p>
        </>
      )}
    </>
  );
}

/** Said plainly, including when it is bad. */
function verdict(c: number) {
  if (c >= 0.86) return 'Wider than it needs to be — the band is conservative.';
  if (c >= 0.74) return 'Close to the 80% it claims.';
  return 'Below the 80% it claims: treat the band as overconfident.';
}

function Cell({ label, value, sub, color }: { label: string; value: string; sub?: string; color?: string }) {
  return (
    <div className="cell">
      <span>{label}</span>
      <strong style={color ? { color } : undefined}>{value}</strong>
      {sub && <em>{sub}</em>}
    </div>
  );
}

/** A probability that does not round a 1-in-2000 event to "0%". */
function pct(p: number) {
  const v = p * 100;
  if (v === 0) return '0%';
  if (v < 1) return `${v.toFixed(2)}%`;
  if (v < 10) return `${v.toFixed(1)}%`;
  return `${v.toFixed(0)}%`;
}

function fmt(x: number) {
  if (!isFinite(x)) return '—';
  const a = Math.abs(x);
  const dp = a >= 1000 ? 0 : a >= 10 ? 2 : a >= 0.1 ? 4 : 6;
  return x.toLocaleString('en-US', { minimumFractionDigits: dp, maximumFractionDigits: dp });
}
