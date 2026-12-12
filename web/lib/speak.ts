/**
 * Speech out, using the browser's own synthesiser.
 *
 * Free, offline, and instant — the reply starts before a hosted
 * text-to-speech service would have finished the round trip. The voices
 * are not as good, which is the trade: in a loud room the thing that
 * matters is that the answer starts immediately and can be cut off the
 * moment the next question starts.
 */

let enabled = false;
let voice: SpeechSynthesisVoice | null = null;

export function voiceAvailable() {
  return typeof window !== 'undefined' && 'speechSynthesis' in window;
}

export function setSpeaking(on: boolean) {
  enabled = on;
  if (!on) stop();
}

export function speakingEnabled() {
  return enabled;
}

/**
 * Pick a voice once. Prefer a local one: a network voice adds latency to
 * the one thing here that is supposed to be immediate, and goes silent
 * entirely when the venue wifi does.
 */
function pick(): SpeechSynthesisVoice | null {
  if (voice) return voice;
  const all = window.speechSynthesis.getVoices();
  if (!all.length) return null;
  const en = all.filter((v) => v.lang.startsWith('en'));
  voice =
    en.find((v) => v.localService && /natural|neural|enhanced/i.test(v.name)) ??
    en.find((v) => v.localService) ??
    en[0] ??
    all[0];
  return voice;
}

export function stop() {
  if (voiceAvailable()) window.speechSynthesis.cancel();
}

export function speak(text: string) {
  if (!enabled || !voiceAvailable()) return;
  const clean = text
    // Model output occasionally arrives with markdown in it however
    // firmly the prompt asks for none, and "asterisk asterisk" read
    // aloud is worse than a stray character on screen.
    .replace(/[*_`#]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!clean) return;

  stop();
  const u = new SpeechSynthesisUtterance(clean.slice(0, 600));
  const v = pick();
  if (v) {
    u.voice = v;
    u.lang = v.lang;
  }
  // Slightly quick: these are short factual answers, and the default
  // cadence reads them like an audiobook.
  u.rate = 1.08;
  u.pitch = 1;
  window.speechSynthesis.speak(u);
}

/**
 * Voice lists load asynchronously in Chrome, and the first call to
 * getVoices() usually returns nothing. Warm it once so the first spoken
 * reply is not the one with the wrong voice.
 */
export function warmVoices() {
  if (!voiceAvailable()) return;
  const load = () => pick();
  load();
  window.speechSynthesis.addEventListener?.('voiceschanged', load, { once: true });
}
