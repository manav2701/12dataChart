'use client';

import { useState } from 'react';
import Terminal from '../../components/Terminal';
import Assistant from '../../components/Assistant';
import { CANDLE_SCHEMES, type CandleScheme } from '../../lib/gambit';

export default function TerminalPage() {
  const [scheme, setScheme] = useState<CandleScheme>('classic');

  return (
    <main className="shell">
      <header className="shell-bar">
        <a className="shell-mark" href="/">
          <span className="shell-mark-dot" />
          Horizon
        </a>
        <nav className="shell-nav">
          <a href="/terminal/" className="on">Terminal</a>
          <a href="/forecast/">Forecast</a>
          <a href="/replay/">Replay</a>
          <a href="/automations/">Automations</a>
          <a href="/agents/">Agents</a>
        </nav>
        <div className="shell-right">
          <label className="pick">
            <span className="pick-label">Candles</span>
            <select
              value={scheme}
              onChange={(e) => setScheme(e.target.value as CandleScheme)}
            >
              {Object.entries(CANDLE_SCHEMES).map(([k, v]) => (
                <option key={k} value={k}>{v.label}</option>
              ))}
            </select>
          </label>
          <span className="pick-note">{CANDLE_SCHEMES[scheme].note}</span>
        </div>
      </header>
      <Terminal scheme={scheme} />
      <Assistant />
    </main>
  );
}
