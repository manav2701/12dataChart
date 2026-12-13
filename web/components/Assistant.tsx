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

import { currentPair } from '../lib/current';
import { useCallback, useEffect, useRef, useState } from 'react';
import Avatar, { type Emotion } from './Avatar';
import { apiBase } from '../lib/transport';
import {
  setSpeaking, speak, stop as stopSpeech, voiceAvailable, warmVoices,
} from '../lib/speak';
import { LiveVoice, liveSupported } from '../lib/voice/live';

interface Line {
  who: 'you' | 'horizon';
  text: string;
  /** A streaming live-voice transcript, which later fragments append to. */
  live?: boolean;
}

/**
 * What the server thinks you meant when you described something without
 * naming it. It is shown as a button rather than acted on, because
 * someone who does not know the word "RSI" cannot tell whether the thing
 * that just appeared is what they asked for.
 */
interface Offer {
  reply: string;
  label: string;
  cmd?: Record<string, unknown>;
  goto?: string;
}

/** Ways people say yes. Short, because a long list starts matching "no". */
const YES = /^(y|ye|yes|yep|yeah|yup|sure|ok|okay|please|go on|go ahead|do it|do that|alright|right|fine|sounds good|why not|perfect|great)\b/i;

type Recognition = {
  start: () => void; stop: () => void; abort: () => void;
  continuous: boolean; interimResults: boolean; lang: string;
  onresult: ((e: { results: ArrayLike<ArrayLike<{ transcript: string }> & { isFinal: boolean }> }) => void) | null;
  onend: (() => void) | null;
  onerror: ((e: { error?: string }) => void) | null;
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

/**
 * What language to listen in.
 *
 * Chrome's accuracy on accented English swings hard on this setting, and a
 * hardcoded en-US is the worst available choice for a room in Dubai: it
 * mishears Indian, Gulf and British English alike. The browser's own locale
 * is a far better guess, and en-US is only the fallback.
 */
function sttLang(): string {
  const l = typeof navigator !== 'undefined' ? navigator.language : '';
  return /^en[-_]/i.test(l) ? l.replace('_', '-') : 'en-US';
}

/** What actually went wrong, in words, instead of a confused face. */
const STT_ERROR: Record<string, string> = {
  'not-allowed': 'The microphone is blocked. Allow it in the padlock menu next to the address bar, then press the mic again.',
  'service-not-allowed': 'The browser refused the speech service. On Chrome this usually means the page is not on https, or a policy blocks it.',
  network:
    'This browser blocks the speech service — Brave and some privacy builds ship it without the keys it needs, so it fails even online. Press live for real two-way voice, which does not use it.',
  'audio-capture': 'No microphone was found. Check the input device, then press the mic again.',
};

export default function Assistant() {
  /* Closed on arrival. It used to open over the chart on every load, which
     put a chat panel on top of the one thing a visitor came to look at --
     and on top of the forecast panel too, if that was open. The launcher
     is still one click away. */
  const [open, setOpen] = useState(false);
  const [emotion, setEmotion] = useState<Emotion>('idle');
  const [listening, setListening] = useState(false);
  const [level, setLevel] = useState(0);
  const [lines, setLines] = useState<Line[]>([]);
  const [offer, setOffer] = useState<Offer | null>(null);
  // The ask() closure is recreated often; a ref means a "yes" typed two
  // renders later still finds the offer it is answering.
  const pending = useRef<Offer | null>(null);
  const [draft, setDraft] = useState('');
  // On by default. This is a voice agent; having to find a chip before it
  // will say anything is most of what "voice isn't working" means. The
  // chip is still there to turn it off, and browsers hold the first
  // utterance until a click anyway, which the mic button provides.
  const [speakBack] = useState(true);
  const rec = useRef<Recognition | null>(null);
  // The good voice: real audio both ways through Gemini Live. Kept beside
  // the browser recogniser rather than replacing it, because this one needs
  // a server key and a working network and the other needs neither.
  const [live, setLive] = useState(false);
  const [liveState, setLiveState] = useState<'off' | 'opening' | 'on'>('off');
  const voice = useRef<LiveVoice | null>(null);
  // Whether the user asked it to stop, as opposed to the recogniser giving
  // up on its own -- which it does constantly, and silently.
  const halted = useRef(false);
  const tries = useRef(0);
  const log = useRef<HTMLDivElement>(null);
  const revert = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Chrome loads its voice list asynchronously and the first getVoices()
  // returns nothing, so the first spoken reply would otherwise come out in
  // whatever default the browser had lying around.
  useEffect(() => { warmVoices(); setSpeaking(true); }, []);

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

  /**
   * Say yes to what was offered.
   *
   * The command goes back to the server rather than straight to the chart,
   * so it reaches every open chart and every agent watching, the same way
   * any other change does.
   */
  const accept = useCallback(async (o: Offer) => {
    pending.current = null;
    setOffer(null);
    if (o.goto) { window.location.href = o.goto; return; }
    if (!o.cmd) return;
    const sym = currentPair();
    try {
      await fetch(`${apiBase()}/v1/view/${sym.replace('/', '-')}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(o.cmd),
      });
      // "Add RSI" -> "Added the RSI.", "Draw a trend line" -> "Drew a
      // trend line." Lowercasing the button label gave "Done — add rsi."
      const past = o.label
        .replace(/^Add /, 'Added the ')
        .replace(/^Draw /, 'Drew ')
        .replace(/^Open /, 'Opened ');
      setLines((l) => [...l, { who: 'horizon', text: `${past}.` }]);
      mood('happy');
    } catch {
      setLines((l) => [...l, { who: 'horizon', text: 'That did not go through.' }]);
      mood('confused');
    }
  }, [mood]);

  const ask = useCallback(async (text: string) => {
    const said = text.trim();
    if (!said) return;

    // "Yes" is an answer to the last question, not a new one. Without
    // this the person agrees to something and the server, which keeps no
    // session, has no idea what they agreed to.
    if (pending.current && YES.test(said)) {
      const o = pending.current;
      setLines((l) => [...l, { who: 'you', text: said }]);
      setDraft('');
      void accept(o);
      return;
    }
    pending.current = null;
    setOffer(null);
    setLines((l) => [...l, { who: 'you', text: said }]);
    setDraft('');
    mood('thinking', 9000);

    try {
      const r = await fetch(`${apiBase()}/v1/chat`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        // The viewer's clock goes with the question. "From 9:37 to 10:15"
        // means the morning they are having, and without this the server
        // resolved it against UTC -- which in Dubai put every drawing four
        // hours from where it was asked for.
        body: JSON.stringify({
          message: said,
          tz_offset_min: -new Date().getTimezoneOffset(),
        }),
      });
      const j = await r.json();
      const reply: string = j.reply ?? 'I did not follow that.';

      // Deliberately NOT applied here. The server broadcasts every view
      // command on /v1/events and the terminal applies it there, which is
      // the only way an agent that never touched this tab can move the
      // chart. Doing it in both places drew every shape twice.
      const changed: string | null =
        (j.commands ?? []).length > 0 ? 'the chart' : null;

      setLines((l) => [...l, { who: 'horizon', text: reply }]);

      if (j.offer) {
        pending.current = j.offer as Offer;
        setOffer(j.offer as Offer);
      }

      if (speakBack && voiceAvailable()) {
        setSpeaking(true);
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
      setLines((l) => [...l, { who: 'horizon', text: 'The engine did not answer. Is the server up?' }]);
      mood('confused');
    }
  }, [mood, speakBack, accept]);

  const toggleLive = useCallback(async () => {
    if (voice.current) {
      voice.current.stop();
      voice.current = null;
      setLive(false);
      setLiveState('off');
      setEmotion('idle');
      return;
    }
    if (!liveSupported()) {
      setLines((l) => [...l, { who: 'horizon', text: 'This browser cannot capture audio. Chrome or Edge can.' }]);
      mood('confused');
      return;
    }
    // The two voices must not both be running: the recogniser would hear
    // the reply and the model would hear itself.
    rec.current?.stop();
    stopSpeech();
    setSpeaking(false);
    setLiveState('opening');

    const v = new LiveVoice({
      onReady: () => { setLive(true); setLiveState('on'); setEmotion('listening'); },
      onHeard: (t) => { if (t.trim()) setDraft(t); },
      onSaid: (t) => {
        if (!t.trim()) return;
        // Transcript arrives in fragments; glue them onto the last line
        // rather than filling the log with syllables.
        setLines((l) => {
          const last = l[l.length - 1];
          if (last && last.who === 'horizon' && last.live) {
            return [...l.slice(0, -1), { ...last, text: last.text + t }];
          }
          return [...l, { who: 'horizon', text: t, live: true }];
        });
      },
      onTool: (_name, _args, ok) => {
        // The server already broadcast the change; the terminal picks it up
        // from /v1/events. Applying it here as well drew everything twice.
        mood(ok ? 'happy' : 'confused');
      },
      onLevel: (x) => setLevel(Math.min(1, x * 2.2)),
      onSpeaking: (on) => setEmotion(on ? 'speaking' : 'listening'),
      onError: (m) => {
        setLines((l) => [...l, { who: 'horizon', text: m }]);
        mood('confused');
        setLive(false);
        setLiveState('off');
      },
      onClosed: () => { voice.current = null; setLive(false); setLiveState('off'); },
    });
    voice.current = v;
    try {
      await v.start();
    } catch (e) {
      voice.current = null;
      setLiveState('off');
      const why = e instanceof Error && /denied|not allowed|Permission/i.test(e.message)
        ? 'The microphone is blocked. Allow it in the padlock menu next to the address bar.'
        : 'Could not start live voice. The microphone button still works.';
      setLines((l) => [...l, { who: 'horizon', text: why }]);
      mood('confused');
    }
  }, [mood]);

  // Never leave a microphone open behind a closed tab.
  useEffect(() => () => { voice.current?.stop(); }, []);

  const toggleMic = useCallback(() => {
    if (listening) { halted.current = true; rec.current?.stop(); return; }
    // Prefer the live session. It is better everywhere, and on Brave it is
    // the only thing that works at all: Brave ships the Web Speech API as
    // a stub with no Google keys behind it, so webkitSpeechRecognition
    // always fails `network` however good the connection is. Proven on the
    // deployed site with the microphone already granted.
    if (!voice.current && liveSupported()) { void toggleLive(); return; }
    const r = recogniser();
    if (!r) {
      setLines((l) => [...l, { who: 'horizon', text: 'This browser has no speech recognition. Chrome or Edge do.' }]);
      mood('confused');
      return;
    }
    stopSpeech();
    halted.current = false;
    tries.current = 0;

    // Continuous, because the first version ended at the first pause: think
    // for half a second mid-sentence and it stopped, returned nothing, and
    // showed a confused cat. That is the failure in the screen recording.
    r.continuous = true;
    r.interimResults = true;
    r.lang = sttLang();

    r.onresult = (e) => {
      const last = e.results[e.results.length - 1];
      const text = last[0].transcript;
      setDraft(text);
      // A crude level, but enough to make the ring and the mouth feel alive.
      setLevel(Math.min(1, text.length / 40));
      if (last.isFinal && text.trim()) {
        // Stop before answering. Left running, the recogniser hears the
        // spoken reply coming out of the speakers, transcribes it, and asks
        // itself the question again -- which in a quiet demo room is an
        // endless loop.
        halted.current = true;
        rec.current?.stop();
        void ask(text);
      }
    };

    r.onerror = (e) => {
      const code = e?.error ?? '';
      // Nothing heard yet is not a failure worth a message; onend restarts.
      if (code === 'no-speech' || code === 'aborted') return;
      halted.current = true;
      const say = STT_ERROR[code] ?? `Speech recognition stopped (${code || 'unknown error'}). You can still type.`;
      // Brave reports `network` even online. Point at the thing that works.
      setLines((l) => [...l, { who: 'horizon', text: say }]);
      mood('confused');
    };

    r.onend = () => {
      setLevel(0);
      // Chrome ends the session after a few silent seconds whatever
      // `continuous` says, so a pause before speaking used to kill it
      // outright. Pick it back up a couple of times before giving up.
      if (!halted.current && tries.current < 3) {
        tries.current += 1;
        try { r.start(); return; } catch { /* already starting; fall through */ }
      }
      setListening(false);
      setEmotion((e) => (e === 'listening' ? 'idle' : e));
    };

    rec.current = r;
    try {
      r.start();
    } catch {
      setLines((l) => [...l, { who: 'horizon', text: 'The microphone is already in use by something else.' }]);
      mood('confused');
      return;
    }
    setListening(true);
    setEmotion('listening');
  }, [listening, ask, mood, toggleLive]);

  if (!open) {
    return (
      <button className="as-tab" onClick={() => setOpen(true)} aria-label="Open the assistant">
        <Avatar emotion="idle" size={34} />
      </button>
    );
  }

  return (
    <aside className="as" aria-label="Horizon assistant">
      <header className="as-top">
        <button className="as-close" onClick={() => setOpen(false)} aria-label="Hide the assistant">
          &times;
        </button>
        {/*
          The avatar IS the microphone. It was a picture beside two chips
          called "voice" and "live", which is three controls for one idea
          and no clue which to press. Now the face you are talking to is
          the thing you press to start talking, and its expression is the
          only status display.
        */}
        <button
          className={`as-face${live ? ' live' : ''}${liveState === 'opening' ? ' opening' : ''}`}
          onClick={() => void toggleLive()}
          disabled={liveState === 'opening'}
          aria-pressed={live}
          aria-label={live ? 'End the live voice session' : 'Start talking to Horizon'}
        >
          <Avatar emotion={emotion} size={104} level={level} />
        </button>
        <div className="as-id">
          <b>Horizon</b>
          <span>{
            emotion === 'listening' ? 'listening\u2026'
            : emotion === 'thinking' ? 'thinking\u2026'
            : emotion === 'speaking' ? 'speaking'
            : emotion === 'confused' ? 'did not follow'
            : emotion === 'happy' ? 'done'
            : live ? 'Listening \u2014 just talk'
            : liveState === 'opening' ? 'Connecting\u2026'
            : 'Tap the cat to talk, or type below'
          }</span>
        </div>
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
        {offer && (
          <div className="as-offer">
            <button onClick={() => void accept(offer)}>{offer.label}</button>
            <button
              className="as-no"
              onClick={() => { pending.current = null; setOffer(null); }}
            >No thanks</button>
          </div>
        )}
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
        >{listening ? 'Stop' : 'Talk'}</button>
        <input
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          placeholder="Ask for what you want to see"
          aria-label="Ask Horizon"
        />
        <button type="submit" className="as-go" aria-label="Send">&crarr;</button>
      </form>
    </aside>
  );
}
