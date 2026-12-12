'use client';

/**
 * The assistant dock: the avatar, a microphone and a text box, sitting over
 * the terminal.
 *
 * It is deliberately thin. The understanding happens on the Rust side at
 * /v1/chat, which answers in about 175 microseconds when the sentence is a
 * command it recognises and falls back to a model only when it is a real
 * question. All this component does is carry words there, hand the reply to
 * lib/bridge, and put the result on the cat's face.
 *
 * The face is the point. A voice agent with no visible state is unnerving:
 * you cannot tell whether it heard you, is thinking, or has died. Four
 * expressions answer that without a word of UI copy.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import Avatar, { type Emotion } from './Avatar';
import { applyToTerminal } from '../lib/bridge';
import { apiBase } from '../lib/transport';
import { speak, stop as stopSpeech, voiceAvailable } from '../lib/speak';

interface Line { who: 'you' | 'aether'; text: string }

type Recognition = {
  start: () => void; stop: () => void; abort: () => void;
  continuous: boolean; interimResults: boolean; lang: string;
  onresult: ((e: { results: ArrayLike<ArrayLike<{ transcript: string }> & { isFinal: boolean }> }) => void) | null;
  onend: (() => void) | null;
  onerror: ((e: { error: string }) => void) | null;
};

function recogniser(): Recognition | null {
  const w = window as unknown as Record<string, new () => Recognition>;
  const C = w.SpeechRecognition ?? w.webkitSpeechRecognition;
  return C ? new C() : null;
}

const PROMPTS = [
  'ethereum fifteen minute',
  'add bollinger and rsi',
  'show me the last two hours',
  'what is happening right now',
];

export default function Assistant() {
  const [open, setOpen] = useState(true);
  const [emotion, setEmotion] = useState<Emotion>('idle');
  const [listening, setListening] = useState(false);
  const [level, setLevel] = useState(0);
  const [lines, setLines] = useState<Line[]>([]);
  const [draft, setDraft] = useState('');
  const [speakBack, setSpeakBack] = useState(false);
  const rec = useRef<Recognition | null>(null);
  const log = useRef<HTMLDivElement>(null);
  const revert = useRef<ReturnType<typeof setTimeout> | null>(null);

  // An expression that never resets reads as a frozen face, so every
  // non-idle mood decays unless something renews it.
  const mood = useCallback((e: Emotion, ms = 2400) => {
    setEmotion(e);
    if (revert.current) clearTimeout(revert.current);
    if (e !== 'listening' && e !== 'speaking') {
      revert.current = setTimeout(() => setEmotion('idle'), ms);
    }
  }, []);

  useEffect(() => {
    log.current?.scrollTo({ top: log.current.scrollHeight, behavior: 'smooth' });
  }, [lines]);

  const ask = useCallback(async (text: string) => {
    const said = text.trim();
    if (!said) return;
    setLines((l) => [...l, { who: 'you', text: said }]);
    setDraft('');
    mood('thinking', 9000);

    try {
      const r = await fetch(`${apiBase()}/v1/chat`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ message: said }),
      });
      const j = await r.json();
      const reply: string = j.reply ?? 'I did not follow that.';

      let changed: string | null = null;
      for (const cmd of j.commands ?? []) changed = applyToTerminal(cmd) ?? changed;

      setLines((l) => [...l, { who: 'aether', text: reply }]);

      if (speakBack && voiceAvailable()) {
        mood('speaking', 0);
        setEmotion('speaking');
        speak(reply);
        // No end-of-speech event is reliable across browsers, so the mouth
        // runs for about as long as the sentence takes to say.
        setTimeout(() => mood(changed ? 'happy' : 'idle'), Math.min(9000, 420 + reply.length * 58));
      } else {
        mood(changed ? 'happy' : 'confused');
      }
    } catch {
      setLines((l) => [...l, { who: 'aether', text: 'The engine did not answer. Is the server up?' }]);
      mood('confused');
    }
  }, [mood, speakBack]);

  const toggleMic = useCallback(() => {
    if (listening) { rec.current?.stop(); return; }
    const r = recogniser();
    if (!r) {
      setLines((l) => [...l, { who: 'aether', text: 'This browser has no speech recognition. Chrome or Edge do.' }]);
      mood('confused');
      return;
    }
    stopSpeech();
    r.continuous = false;
    r.interimResults = true;
    r.lang = 'en-US';
    r.onresult = (e) => {
      const last = e.results[e.results.length - 1];
      const text = last[0].transcript;
      setDraft(text);
      // A crude level, but enough to make the ring and the mouth feel alive.
      setLevel(Math.min(1, text.length / 40));
      if (last.isFinal) void ask(text);
    };
    r.onerror = () => { setListening(false); mood('confused'); };
    r.onend = () => { setListening(false); setLevel(0); setEmotion((e) => (e === 'listening' ? 'idle' : e)); };
    rec.current = r;
    r.start();
    setListening(true);
    setEmotion('listening');
  }, [listening, ask, mood]);

  if (!open) {
    return (
      <button className="as-tab" onClick={() => setOpen(true)} aria-label="Open the assistant">
        <Avatar emotion="idle" size={34} />
      </button>
    );
  }

  return (
    <aside className="as" aria-label="Aether assistant">
      <header className="as-top">
        <Avatar emotion={emotion} size={46} level={level} />
        <div className="as-id">
          <b>Aether</b>
          <span>{
            emotion === 'listening' ? 'listening\u2026'
            : emotion === 'thinking' ? 'thinking\u2026'
            : emotion === 'speaking' ? 'speaking'
            : emotion === 'confused' ? 'did not follow'
            : emotion === 'happy' ? 'done'
            : 'ask for what you want to see'
          }</span>
        </div>
        <button
          className={`as-chip${speakBack ? ' on' : ''}`}
          onClick={() => { setSpeakBack((v) => !v); if (speakBack) stopSpeech(); }}
          title="Speak the replies out loud"
        >voice</button>
        <button className="as-chip" onClick={() => setOpen(false)} aria-label="Hide">&times;</button>
      </header>

      <div className="as-log" ref={log}>
        {lines.length === 0 && (
          <div className="as-hint">
            {PROMPTS.map((p) => (
              <button key={p} onClick={() => void ask(p)}>{p}</button>
            ))}
          </div>
        )}
        {lines.map((l, i) => (
          <p key={i} className={`as-line as-${l.who}`}>{l.text}</p>
        ))}
      </div>

      <form
        className="as-ask"
        onSubmit={(e) => { e.preventDefault(); void ask(draft); }}
      >
        <button
          type="button"
          className={`as-mic${listening ? ' on' : ''}`}
          onClick={toggleMic}
          aria-label={listening ? 'Stop listening' : 'Start listening'}
        >{listening ? '\u25a0' : '\u25cf'}</button>
        <input
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          placeholder="ethereum 15 minute with bollinger"
          aria-label="Ask Aether"
        />
        <button type="submit" className="as-go" aria-label="Send">&crarr;</button>
      </form>
    </aside>
  );
}
