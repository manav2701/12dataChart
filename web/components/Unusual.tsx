'use client';

/**
 * "Is this bar actually unusual, or does it just look big?"
 *
 * The readout follows the crosshair, and falls back to the live bar
 * when the cursor is off the chart, so it always has something to say.
 *
 * The line under each figure is the part worth reading: it names what
 * the comparison was made against. A number that will not tell you its
 * denominator is a number you cannot argue with.
 */

import { Reading, basisLabel, describe } from '../lib/unusual';

function fmt(v: number) {
  if (v === 0) return '0';
  const abs = Math.abs(v);
  const digits = abs >= 1000 ? 0 : abs >= 1 ? 2 : 5;
  return v.toLocaleString(undefined, { maximumFractionDigits: digits });
}

function tone(r: Reading): string {
  if (r.pct === null) return '';
  if (r.pct >= 95) return ' hot';
  if (r.pct >= 80) return ' warm';
  if (r.pct < 5) return ' cold';
  return '';
}

export default function Unusual({
  readings,
  live,
}: {
  readings: Reading[];
  live: boolean;
}) {
  if (!readings.length) return null;
  const basis = readings.find((r) => r.basis !== 'none');

  return (
    <div className="term-unusual">
      <div className="term-unusual-head">
        <b>How unusual</b>
        <span>{live ? 'live bar' : 'bar under the cursor'}</span>
      </div>

      {readings.map((r) => (
        <div key={r.key} className={`term-unusual-row${tone(r)}`}>
          <span className="u-label">{r.label}</span>
          <span className="u-value">{r.absent ? '—' : fmt(r.value)}</span>
          <span className="u-pct">
            {r.pct === null ? '' : `${Math.round(r.pct)}th`}
          </span>
          <span className="u-word">
            {describe(r)}
            {r.ratio !== null && r.ratio >= 1.5 && (
              <em> · {r.ratio.toFixed(1)}× typical</em>
            )}
          </span>
          {/* The distribution, as a bar. Where the marker sits is the
              percentile; a number and a position are easier to trust
              together than either alone. */}
          {r.pct !== null && (
            <span className="u-strip">
              <i style={{ left: `${Math.min(99, Math.max(1, r.pct))}%` }} />
            </span>
          )}
        </div>
      ))}

      <p className="term-unusual-foot">
        {basis
          ? basisLabel(basis.basis, basis.n)
          : 'not enough history to compare'}
        {basis?.basis === 'slot' && (
          <> — not a trailing average, which would call every quiet hour unusual.</>
        )}
      </p>
    </div>
  );
}
