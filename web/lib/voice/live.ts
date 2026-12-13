/**
 * Live voice: the microphone goes to the server, speech comes back.
 *
 * The browser's own SpeechRecognition transcribes to text and stops there;
 * the reply is then read by whatever synthesiser the operating system
 * happens to have. This path is audio the whole way, through our own
 * server to Gemini Live, which means it hears tone and hesitation, copes
 * with accented and broken English, and can be interrupted mid-sentence.
 *
 * Two AudioContexts on purpose. Capture runs at 16 kHz because that is
 * what the model wants, playback at 24 kHz because that is what it sends,
 * and asking one context to do both means resampling one of them by hand.
 */

const CAPTURE_HZ = 16_000;
const PLAYBACK_HZ = 24_000;

/** Roughly 40ms of audio per frame: small enough to feel live, large
 *  enough that we are not sending a websocket message every 8ms. */
const FRAME = 640;

/** Runs on the audio thread, so it must not allocate more than it has to. */
const WORKLET = `
class Cap extends AudioWorkletProcessor {
  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    if (ch) {
      const pcm = new Int16Array(ch.length);
      let peak = 0;
      for (let i = 0; i < ch.length; i++) {
        const s = Math.max(-1, Math.min(1, ch[i]));
        pcm[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
        const a = s < 0 ? -s : s;
        if (a > peak) peak = a;
      }
      this.port.postMessage({ pcm, peak }, [pcm.buffer]);
    }
    return true;
  }
}
registerProcessor('cap', Cap);
`;

export interface LiveEvents {
  onReady?: () => void;
  /** What it heard you say. */
  onHeard?: (text: string) => void;
  /** What it is saying back. */
  onSaid?: (text: string) => void;
  onTool?: (name: string, args: unknown, ok: boolean) => void;
  onSpeaking?: (on: boolean) => void;
  onLevel?: (v: number) => void;
  onError?: (message: string) => void;
  onClosed?: () => void;
}

export function liveSupported(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof AudioContext !== 'undefined' &&
    !!navigator.mediaDevices?.getUserMedia
  );
}

export class LiveVoice {
  private ws: WebSocket | null = null;
  private mic: MediaStream | null = null;
  private capCtx: AudioContext | null = null;
  private outCtx: AudioContext | null = null;
  private node: AudioWorkletNode | null = null;
  private pending: Int16Array[] = [];
  private held = 0;
  /** When the next chunk of reply should start, in output-context time. */
  private nextAt = 0;
  private playing: AudioBufferSourceNode[] = [];
  private speaking = false;
  private stopped = false;

  constructor(private ev: LiveEvents = {}) {}

  async start(): Promise<void> {
    this.stopped = false;
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    const ws = new WebSocket(`${proto}://${location.host}/v1/voice`);
    ws.binaryType = 'arraybuffer';
    this.ws = ws;

    ws.onmessage = (e) => this.onMessage(e);
    ws.onerror = () => this.ev.onError?.('The voice connection failed.');
    ws.onclose = () => { this.teardownAudio(); this.ev.onClosed?.(); };

    await new Promise<void>((ok, bad) => {
      ws.onopen = () => ok();
      setTimeout(() => bad(new Error('timed out opening the voice socket')), 12_000);
    });

    // The microphone is asked for only after the socket is up, so a user who
    // is going to get an error does not get a permission prompt first.
    this.mic = await navigator.mediaDevices.getUserMedia({
      audio: {
        channelCount: 1,
        // The model does its own turn detection; the browser's aggressive
        // noise gate would chop the start of quiet speech before it ever
        // reaches it. Echo cancellation stays ON -- without it the reply
        // coming out of the speakers is heard as a new question.
        echoCancellation: true,
        noiseSuppression: false,
        autoGainControl: true,
      },
    });

    const cap = new AudioContext({ sampleRate: CAPTURE_HZ });
    this.capCtx = cap;
    await cap.audioWorklet.addModule(
      URL.createObjectURL(new Blob([WORKLET], { type: 'application/javascript' })),
    );
    const src = cap.createMediaStreamSource(this.mic);
    const node = new AudioWorkletNode(cap, 'cap');
    this.node = node;
    node.port.onmessage = (e) => this.onCaptured(e.data as { pcm: Int16Array; peak: number });
    src.connect(node);
    // A worklet with no destination is allowed to be culled; a muted gain
    // node keeps the graph alive without making a sound.
    const mute = cap.createGain();
    mute.gain.value = 0;
    node.connect(mute).connect(cap.destination);

    this.outCtx = new AudioContext({ sampleRate: PLAYBACK_HZ });
    await this.outCtx.resume();
  }

  private onCaptured(d: { pcm: Int16Array; peak: number }) {
    this.ev.onLevel?.(d.peak);
    this.pending.push(d.pcm);
    this.held += d.pcm.length;
    if (this.held < FRAME) return;

    const out = new Int16Array(this.held);
    let at = 0;
    for (const c of this.pending) { out.set(c, at); at += c.length; }
    this.pending = [];
    this.held = 0;
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(out.buffer);
  }

  private onMessage(e: MessageEvent) {
    if (e.data instanceof ArrayBuffer) { this.play(e.data); return; }
    let v: Record<string, unknown>;
    try { v = JSON.parse(e.data as string); } catch { return; }
    switch (v.type) {
      case 'ready': this.ev.onReady?.(); break;
      case 'heard': this.ev.onHeard?.(String(v.text ?? '')); break;
      case 'said': this.ev.onSaid?.(String(v.text ?? '')); break;
      case 'tool': this.ev.onTool?.(String(v.name ?? ''), v.args, v.ok !== false); break;
      case 'error': this.ev.onError?.(String(v.message ?? 'Voice failed.')); break;
      case 'interrupted': this.flush(); break;
      case 'turn_end':
        // Let whatever is already scheduled finish before saying it stopped.
        setTimeout(() => this.setSpeaking(false), Math.max(0, (this.nextAt - (this.outCtx?.currentTime ?? 0)) * 1000));
        break;
    }
  }

  /** Queue a chunk of reply so it butts up against the previous one. */
  private play(buf: ArrayBuffer) {
    const ctx = this.outCtx;
    if (!ctx || this.stopped) return;
    const pcm = new Int16Array(buf);
    if (!pcm.length) return;

    const audio = ctx.createBuffer(1, pcm.length, PLAYBACK_HZ);
    const ch = audio.getChannelData(0);
    for (let i = 0; i < pcm.length; i++) ch[i] = pcm[i] / 0x8000;

    const src = ctx.createBufferSource();
    src.buffer = audio;
    src.connect(ctx.destination);
    // A little ahead of now, or the first chunk of a reply clips.
    const at = Math.max(ctx.currentTime + 0.06, this.nextAt);
    src.start(at);
    this.nextAt = at + audio.duration;
    this.playing.push(src);
    src.onended = () => { this.playing = this.playing.filter((s) => s !== src); };
    this.setSpeaking(true);
  }

  /** Barge-in: drop everything still queued, immediately. */
  private flush() {
    for (const s of this.playing) { try { s.stop(); } catch { /* already done */ } }
    this.playing = [];
    this.nextAt = this.outCtx?.currentTime ?? 0;
    this.setSpeaking(false);
  }

  private setSpeaking(on: boolean) {
    if (on === this.speaking) return;
    this.speaking = on;
    this.ev.onSpeaking?.(on);
  }

  /** Ask in text, hear the answer out loud. */
  sendText(text: string) {
    if (this.ws?.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify({ type: 'text', text }));
    }
  }

  private teardownAudio() {
    this.flush();
    this.node?.port.close();
    this.node?.disconnect();
    this.mic?.getTracks().forEach((t) => t.stop());
    void this.capCtx?.close().catch(() => {});
    void this.outCtx?.close().catch(() => {});
    this.node = null; this.mic = null; this.capCtx = null; this.outCtx = null;
  }

  stop() {
    this.stopped = true;
    this.teardownAudio();
    try { this.ws?.close(); } catch { /* already closing */ }
    this.ws = null;
  }
}
