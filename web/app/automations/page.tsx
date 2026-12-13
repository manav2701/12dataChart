'use client';

/**
 * Automations: the question the chart cannot answer.
 *
 * A chart tells you what is happening while you are looking at it. This is
 * for the rest of the time. Layout follows the shape people already know
 * from tools like Elfa -- templates along the top, your own rules below,
 * activity beside them -- because an operations screen is not the place to
 * be original about where things live.
 */

import { useCallback, useEffect, useMemo, useState } from 'react';

type Trigger = Record<string, unknown> & { kind: string };
type ActionT = Record<string, unknown> & { kind: string };

interface Automation {
  id: number;
  name: string;
  symbol: string;
  interval: string;
  trigger: Trigger;
  actions: ActionT[];
  enabled: boolean;
  once: boolean;
  cooldown_s: number;
  created_at: number;
  last_fired: number | null;
  fire_count: number;
  state: string;
  summary: string;
  does: string[];
}

interface Activity {
  id: number;
  automation_id: number;
  name: string;
  symbol: string;
  at: number;
  message: string;
  delivered: string[];
}

interface Template {
  id: string;
  name: string;
  badge: string;
  blurb: string;
  trigger: Trigger;
  actions: ActionT[];
  once: boolean;
}

const TABS = ['active', 'draft', 'triggered', 'expired'] as const;
type Tab = (typeof TABS)[number];

const ago = (t: number) => {
  const s = Math.max(0, Math.round((Date.now() - t) / 1000));
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  if (s < 86400) return `${Math.round(s / 3600)}h ago`;
  return `${Math.round(s / 86400)}d ago`;
};

export default function Automations() {
  const [rules, setRules] = useState<Automation[]>([]);
  const [counts, setCounts] = useState<Record<string, number>>({});
  const [activity, setActivity] = useState<Activity[]>([]);
  const [templates, setTemplates] = useState<Template[]>([]);
  const [symbols, setSymbols] = useState<string[]>([]);
  const [tab, setTab] = useState<Tab>('active');
  const [draft, setDraft] = useState<Template | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    const [a, b] = await Promise.all([
      fetch('/v1/automations').then((r) => r.json()),
      fetch('/v1/automations/activity').then((r) => r.json()),
    ]);
    setRules(a.automations ?? []);
    setCounts(a.counts ?? {});
    setActivity(b.activity ?? []);
  }, []);

  useEffect(() => {
    void load();
    void fetch('/v1/automations/templates').then((r) => r.json()).then((d) => setTemplates(d.templates ?? []));
    void fetch('/v1/symbols').then((r) => r.json()).then((d) =>
      setSymbols((d.symbols ?? []).map((s: { symbol: string }) => s.symbol)));
    // The watcher runs every two seconds; matching it keeps the feed
    // honest without making the page a load generator.
    const t = setInterval(() => void load(), 3000);
    return () => clearInterval(t);
  }, [load]);

  const shown = useMemo(() => rules.filter((r) => r.state === tab), [rules, tab]);

  const toggle = async (r: Automation) => {
    await fetch(`/v1/automations/${r.id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ enabled: !r.enabled }),
    });
    void load();
  };

  const remove = async (r: Automation) => {
    await fetch(`/v1/automations/${r.id}`, { method: 'DELETE' });
    void load();
  };

  return (
    <main className="shell">
      <header className="shell-bar">
        <a className="shell-mark" href="/">
          <span className="shell-mark-dot" />
          Horizon
        </a>
        <nav className="shell-nav">
          <a href="/terminal/">Terminal</a>
          <a href="/forecast/">Forecast</a>
          <a href="/replay/">Replay</a>
          <a href="/automations/" className="on">Automations</a>
          <a href="/agents/">Agents</a>
        </nav>
        <div className="shell-right">
          <span className="pick-note">Watched on the server, every two seconds.</span>
        </div>
      </header>

      <div className="au-page">
        <section className="au-start">
          <div className="au-head">
            <h2>Get started</h2>
            <span className="au-sub">Seven conditions the engine already knows how to check.</span>
          </div>
          <div className="au-cards">
            {/* Three, not the full catalogue. A first screen that offers a
                dozen choices is a screen nobody starts from; the rest are
                reachable once one of these exists. */}
            {templates.slice(0, 3).map((t) => (
              <button key={t.id} className="au-card" onClick={() => setDraft(t)}>
                <span className="au-card-top" />
                <span className="au-card-row">
                  <span className="au-badge">{t.badge}</span>
                  <span className="au-card-name">{t.name}</span>
                </span>
                <span className="au-card-blurb">{t.blurb}</span>
              </button>
            ))}
          </div>
        </section>

        <section className="au-mine">
          <div className="au-head">
            <h2>My automations</h2>
            <button className="au-new" onClick={() => setDraft(templates[1] ?? templates[0] ?? null)}>
              New automation
            </button>
          </div>

          <div className="au-split">
            <div className="au-list">
              <div className="au-tabs">
                {TABS.map((t) => (
                  <button
                    key={t}
                    className={`au-tab${tab === t ? ' on' : ''}`}
                    onClick={() => setTab(t)}
                  >
                    {t[0].toUpperCase() + t.slice(1)}
                    <span className="au-count">{counts[t] ?? 0}</span>
                  </button>
                ))}
              </div>

              <div className="au-rows">
                {shown.length === 0 && (
                  <div className="au-empty">
                    <div className="au-empty-mark">◇</div>
                    <p>No {tab} automations</p>
                    <span>
                      {tab === 'active'
                        ? 'Pick a card above and it starts watching immediately.'
                        : tab === 'triggered'
                        ? 'Nothing has fired yet. Rules only fire when a condition becomes true, not while it stays true.'
                        : 'Nothing here.'}
                    </span>
                  </div>
                )}
                {shown.map((r) => (
                  <article key={r.id} className="au-row">
                    <div className="au-row-main">
                      <div className="au-row-title">
                        <span className={`au-dot ${r.state}`} />
                        {r.name}
                      </div>
                      <div className="au-row-when">
                        <b>{r.symbol}</b> · {r.interval} · {r.summary}
                        {r.once && <span className="au-pill">once</span>}
                      </div>
                      <div className="au-row-does">
                        {r.does.map((d) => (
                          <span key={d} className="au-chip">{d}</span>
                        ))}
                        {r.fire_count > 0 && (
                          <span className="au-chip fired">
                            fired {r.fire_count}× · {r.last_fired ? ago(r.last_fired) : ''}
                          </span>
                        )}
                      </div>
                    </div>
                    <div className="au-row-act">
                      <button onClick={() => void toggle(r)}>{r.enabled ? 'Pause' : 'Resume'}</button>
                      <button className="au-del" onClick={() => void remove(r)}>Delete</button>
                    </div>
                  </article>
                ))}
              </div>
            </div>

            <aside className="au-feed">
              <div className="au-feed-head">Latest activity</div>
              {activity.length === 0 && (
                <div className="au-empty">
                  <div className="au-empty-mark">⌁</div>
                  <p>No activity yet</p>
                  <span>Every firing lands here, with what each action actually did.</span>
                </div>
              )}
              {activity.map((a) => (
                <div key={a.id} className="au-event">
                  <div className="au-event-top">
                    <span className="au-event-name">{a.name}</span>
                    <span className="au-event-at">{ago(a.at)}</span>
                  </div>
                  <div className="au-event-msg">{a.message}</div>
                  <div className="au-event-did">
                    {a.delivered.map((d, i) => (
                      <span key={i} className={`au-chip${/failed|not configured|refused|rejected/.test(d) ? ' bad' : ' ok'}`}>
                        {d}
                      </span>
                    ))}
                  </div>
                </div>
              ))}
            </aside>
          </div>
        </section>
      </div>

      {draft && (
        <Builder
          template={draft}
          symbols={symbols}
          busy={busy}
          onClose={() => setDraft(null)}
          onSave={async (body) => {
            setBusy(true);
            const r = await fetch('/v1/automations', {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify(body),
            });
            setBusy(false);
            if (r.ok) { setDraft(null); setTab('active'); void load(); }
            else { const e = await r.json().catch(() => ({})); alert(e.error ?? 'Could not create that.'); }
          }}
        />
      )}
    </main>
  );
}

// ---------------------------------------------------------------------

const KINDS: { kind: string; label: string; field?: string; unit?: string; preset: Record<string, unknown> }[] = [
  { kind: 'price_above', label: 'Price rises above', field: 'value', preset: { value: 110000 } },
  { kind: 'price_below', label: 'Price falls below', field: 'value', preset: { value: 90000 } },
  { kind: 'percent_move', label: 'Moves at least', field: 'percent', unit: '%', preset: { window: '1h', percent: 2.5 } },
  { kind: 'rsi_above', label: 'RSI goes above', field: 'value', preset: { value: 70 } },
  { kind: 'rsi_below', label: 'RSI drops below', field: 'value', preset: { value: 30 } },
  { kind: 'trend_turns', label: 'Trend turns', preset: { to: 'down' } },
  { kind: 'volatility_above', label: 'Volatility percentile over', field: 'percentile', preset: { percentile: 0.9 } },
  { kind: 'near_level', label: 'Comes within', field: 'within_pct', unit: '% of a level', preset: { within_pct: 0.25 } },
  { kind: 'daily', label: 'Every day at (UTC)', preset: { at_utc: '04:00' } },
];

function Builder({
  template, symbols, busy, onClose, onSave,
}: {
  template: Template;
  symbols: string[];
  busy: boolean;
  onClose: () => void;
  onSave: (body: unknown) => void;
}) {
  const [name, setName] = useState(template.name);
  const [symbol, setSymbol] = useState(symbols[0] ?? 'BTC/USD');
  const [interval, setInterval] = useState('1min');
  const [trigger, setTrigger] = useState<Trigger>(template.trigger);
  const [once, setOnce] = useState(template.once);
  const [email, setEmail] = useState('');
  const [webhook, setWebhook] = useState('');
  const [annotate, setAnnotate] = useState(
    template.actions.some((a) => a.kind === 'annotate'),
  );

  const spec = KINDS.find((k) => k.kind === trigger.kind) ?? KINDS[0];

  const pick = (kind: string) => {
    const s = KINDS.find((k) => k.kind === kind)!;
    setTrigger({ kind, ...s.preset });
  };

  return (
    <div className="au-modal" role="dialog" aria-label="New automation">
      <div className="au-sheet">
        <header>
          <h3>New automation</h3>
          <button onClick={onClose} aria-label="Close">×</button>
        </header>

        <label className="au-f">
          <span>Name</span>
          <input value={name} onChange={(e) => setName(e.target.value)} maxLength={80} />
        </label>

        <div className="au-f2">
          <label className="au-f">
            <span>Symbol</span>
            <select value={symbol} onChange={(e) => setSymbol(e.target.value)}>
              {symbols.map((s) => <option key={s} value={s}>{s}</option>)}
            </select>
          </label>
          <label className="au-f">
            <span>Interval</span>
            <select value={interval} onChange={(e) => setInterval(e.target.value)}>
              {['1min', '5min', '15min', '1h', '1day'].map((t) => <option key={t} value={t}>{t}</option>)}
            </select>
          </label>
        </div>

        <label className="au-f">
          <span>When</span>
          <select value={trigger.kind} onChange={(e) => pick(e.target.value)}>
            {KINDS.map((k) => <option key={k.kind} value={k.kind}>{k.label}</option>)}
          </select>
        </label>

        {spec.field && (
          <label className="au-f">
            <span>Value{spec.unit ? ` (${spec.unit})` : ''}</span>
            <input
              type="number"
              step="any"
              value={String(trigger[spec.field] ?? '')}
              onChange={(e) => setTrigger({ ...trigger, [spec.field!]: Number(e.target.value) })}
            />
          </label>
        )}
        {trigger.kind === 'percent_move' && (
          <label className="au-f">
            <span>Over</span>
            <select value={String(trigger.window)} onChange={(e) => setTrigger({ ...trigger, window: e.target.value })}>
              {['5m', '1h', '24h'].map((w) => <option key={w} value={w}>{w}</option>)}
            </select>
          </label>
        )}
        {trigger.kind === 'trend_turns' && (
          <label className="au-f">
            <span>To</span>
            <select value={String(trigger.to)} onChange={(e) => setTrigger({ ...trigger, to: e.target.value })}>
              {['up', 'down', 'flat'].map((w) => <option key={w} value={w}>{w}</option>)}
            </select>
          </label>
        )}
        {trigger.kind === 'daily' && (
          <label className="au-f">
            <span>Time (UTC)</span>
            <input value={String(trigger.at_utc)} onChange={(e) => setTrigger({ ...trigger, at_utc: e.target.value })} placeholder="04:00" />
          </label>
        )}

        <div className="au-then">
          <span className="au-then-label">Then</span>
          <label className="au-check"><input type="checkbox" checked readOnly /> Record it in the activity feed</label>
          <label className="au-check">
            <input type="checkbox" checked={annotate} onChange={(e) => setAnnotate(e.target.checked)} />
            Draw it on the chart
          </label>
          <label className="au-f">
            <span>Email to</span>
            <input value={email} onChange={(e) => setEmail(e.target.value)} placeholder="you@example.com — needs RESEND_API_KEY" />
          </label>
          <label className="au-f">
            <span>Webhook</span>
            <input value={webhook} onChange={(e) => setWebhook(e.target.value)} placeholder="https://… (https only)" />
          </label>
          <label className="au-check">
            <input type="checkbox" checked={once} onChange={(e) => setOnce(e.target.checked)} />
            Turn itself off after firing once
          </label>
        </div>

        <p className="au-note">
          A rule only fires when its condition <em>becomes</em> true. Create one whose
          condition already holds and it waits for the next crossing rather than firing now.
        </p>

        <footer>
          <button onClick={onClose}>Cancel</button>
          <button
            className="au-primary"
            disabled={busy || !name.trim()}
            onClick={() => {
              const actions: ActionT[] = [{ kind: 'notify' }];
              if (annotate) actions.push({ kind: 'annotate' });
              if (email.trim()) actions.push({ kind: 'email', to: email.trim() });
              if (webhook.trim()) actions.push({ kind: 'webhook', url: webhook.trim() });
              onSave({ name: name.trim(), symbol, interval, trigger, actions, once, enabled: true });
            }}
          >{busy ? 'Creating…' : 'Create automation'}</button>
        </footer>
      </div>
    </div>
  );
}
