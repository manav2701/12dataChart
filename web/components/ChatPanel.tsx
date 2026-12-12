'use client';

import { useEffect, useRef, useState } from 'react';
import { apiBase } from '../lib/transport';
import { setSpeaking, speak, stop as stopSpeaking, voiceAvailable, warmVoices } from '../lib/speak';
import { ViewCmd } from '../lib/viewcmd';

export interface Msg {
  role: 'user' | 'assistant';
  content: string;
  /** Which path answered — shown, because the fallback is a feature. */
  source?: 'parser' | 'model';
  ms?: number;
  tools?: string[];
}

export interface ChatResult {
  reply: string;
  commands: ViewCmd[];
  source: 'parser' | 'model';
  tools_used: string[];
  ms: number;
}

/**
 * The chat panel.
 *
 * Deliberately thin: it collects a line, posts it, and hands the resulting
 * view commands to the page. It holds the transcript because the server
 * holds no session — which is what lets two tabs and an external agent all
 * talk to the same endpoint without sharing a conversation.
 */
export default function ChatPanel({
  symbol, interval, onCommands, busyHint,
}: {
  symbol: string;
  interval: string;
  onCommands: (cmds: ViewCmd[], note?: string) => void;
  busyHint?: string;
}) {
  const [msgs, setMsgs] = useState<Msg[]>([]);
  const [draft, setDraft] = useState('');
  const [busy, setBusy] = useState(false);
  const [listening, setListening] = useState(false);
  const [voiceErr, setVoiceErr] = useState<string | null>(null);
  /**
   * Speaking replies is off until asked for. A page that starts talking on
   * its own is a page people close, and in a room full of demos it is
   * actively rude.
   */
  const [speakOn, setSpeakOn] = useState(false);
  const scroller = useRef<HTMLDivElement>(null);
  const recog = useRef<any>(null);

  useEffect(() => {
    scroller.current?.scrollTo({ top: scroller.current.scrollHeight, behavior: 'smooth' });
  }, [msgs, busy]);

  useEffect(() => {
    warmVoices();
    return () => stopSpeaking();
  }, []);

  async function send(text: string) {
    const line = text.trim();
    if (!line || busy) return;
    setDraft('');
    const history = msgs.slice(-6).map((m) => ({ role: m.role, content: m.content }));
    setMsgs((m) => [...m, { role: 'user', content: line }]);
    setBusy(true);
    try {
      const r = await fetch(`${apiBase()}/v1/chat`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ message: line, symbol, interval, history }),
      });
      const j: ChatResult = await r.json();
      setMsgs((m) => [
        ...m,
        { role: 'assistant', content: j.reply, source: j.source, ms: j.ms, tools: j.tools_used },
      ]);
      speak(j.reply);
      if (j.commands?.length) onCommands(j.commands, j.reply);
    } catch {
      setMsgs((m) => [
        ...m,
        { role: 'assistant', content: 'I could not reach the server just then.' },
      ]);
    } finally {
      setBusy(false);
    }
  }

  /**
   * Voice in, using the browser's own recogniser.
   *
   * Free, no key, and no round trip — the transcript arrives before a
   * server-side model would have finished receiving the audio. Chrome's
   * implementation is Google's, which handles accents and casual phrasing
   * better than anything we would ship ourselves. It is Chrome and Edge
   * only; elsewhere the button simply does not appear.
   */
  function toggleMic() {
    if (listening) {
      recog.current?.stop();
      return;
    }
    const Ctor =
      (window as any).SpeechRecognition ?? (window as any).webkitSpeechRecognition;
    if (!Ctor) {
      setVoiceErr('This browser has no speech recognition. Chrome or Edge does.');
      return;
    }
    const r = new Ctor();
    r.lang = 'en-US';
    r.interimResults = true;
    r.continuous = false;
    r.maxAlternatives = 1;

    let finalText = '';
    r.onresult = (e: any) => {
      let interim = '';
      for (let i = e.resultIndex; i < e.results.length; i++) {
        const t = e.results[i][0].transcript;
        if (e.results[i].isFinal) finalText += t;
        else interim += t;
      }
      // Show it landing, so the user can see they were heard before the
      // answer comes back.
      setDraft((finalText + interim).trim());
    };
    r.onerror = (e: any) => {
      setVoiceErr(
        e.error === 'not-allowed'
          ? 'Microphone permission was declined.'
          : `Speech recognition: ${e.error}`,
      );
      setListening(false);
    };
    r.onend = () => {
      setListening(false);
      // Send on release, so it is push-to-talk rather than a thing you
      // have to go and click a second button to confirm.
      const said = finalText.trim();
      if (said) send(said);
    };
    setVoiceErr(null);
    // Never talk over the person. If a previous answer is still being
    // read out when they start speaking, it stops.
    stopSpeaking();
    setListening(true);
    recog.current = r;
    r.start();
  }

  const hasVoice =
    typeof window !== 'undefined' &&
    !!((window as any).SpeechRecognition ?? (window as any).webkitSpeechRecognition);

  return (
    <div className="chat">
      <div className="chat-log" ref={scroller}>
        {msgs.length === 0 && (
          <div className="chat-empty">
            <p>Ask for what you want to see.</p>
            <div className="chips">
              {[
                '5 minute with RSI',
                'last two hours',
                'what if it hits 103000',
                "what's happening right now",
                'remove the indicators',
              ].map((s) => (
                <button key={s} onClick={() => send(s)} disabled={busy}>
                  {s}
                </button>
              ))}
            </div>
          </div>
        )}

        {msgs.map((m, i) => (
          <div key={i} className={`bubble ${m.role}`}>
            <p>{m.content}</p>
            {m.role === 'assistant' && m.source && (
              <span className="meta">
                {m.source === 'parser' ? 'matched locally' : 'model'}
                {m.tools?.length ? ` · ${m.tools.join(', ')}` : ''}
                {typeof m.ms === 'number' ? ` · ${m.ms}ms` : ''}
              </span>
            )}
          </div>
        ))}

        {busy && <div className="bubble assistant pending">{busyHint ?? 'thinking…'}</div>}
      </div>

      {voiceErr && <p className="chat-err">{voiceErr}</p>}

      <form
        className="chat-input"
        onSubmit={(e) => {
          e.preventDefault();
          send(draft);
        }}
      >
        {voiceAvailable() && (
          <button
            type="button"
            className="spk"
            data-on={speakOn}
            onClick={() => {
              const next = !speakOn;
              setSpeakOn(next);
              setSpeaking(next);
            }}
            title={speakOn ? 'Stop reading replies aloud' : 'Read replies aloud'}
            aria-label={speakOn ? 'Stop reading replies aloud' : 'Read replies aloud'}
          >
            {speakOn ? '🔊' : '🔈'}
          </button>
        )}
        {hasVoice && (
          <button
            type="button"
            className="mic"
            data-on={listening}
            onClick={toggleMic}
            title={listening ? 'Stop listening' : 'Speak'}
            aria-label={listening ? 'Stop listening' : 'Speak'}
          >
            {listening ? '■' : '●'}
          </button>
        )}
        <input
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          placeholder={listening ? 'listening…' : 'show me 5 minute with RSI'}
          disabled={busy}
          autoComplete="off"
        />
        <button type="submit" disabled={busy || !draft.trim()}>
          ↵
        </button>
      </form>
    </div>
  );
}
