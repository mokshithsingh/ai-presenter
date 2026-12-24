const ANSWER_RATE = 24_000;
const QUESTION_RATE = 16_000;
const FLUSH_MS = 300;

const NO_MIC = {
  NotAllowedError: 'The microphone is blocked. Allow it from the address bar, or type your question.',
  NotFoundError: 'No microphone was found. You can type your question instead.',
};
export const micProblem = (err) => NO_MIC[err.name] ?? `The microphone didn’t start (${err.message}). You can type your question instead.`;

/** The caption of a slide's narration at a moment. */
export const captionAt = (slide, time) => slide.captions.findLast(([start]) => start <= time + 0.05)?.[1] ?? '';

/** Plays a spoken answer: small pieces of sound that arrive one after another, joined without gaps. */
export class AnswerPlayer {
  #context = null;
  #end = 0; // when the last piece queued so far finishes
  #pieces = new Set();
  #timers = new Set();
  #volume = null;
  #muted = false;

  constructor(onQuiet) { this.onQuiet = onQuiet; }

  /** Must be called from a click or key press, or the browser keeps it silent. */
  unlock() {
    if (!this.#context) {
      this.#context = new AudioContext({ sampleRate: ANSWER_RATE });
      this.#volume = this.#context.createGain();
      this.#volume.connect(this.#context.destination);
      this.mute(this.#muted);
    }
    if (this.#context.state === 'suspended') this.#context.resume();
  }

  mute(muted) {
    this.#muted = muted;
    if (this.#volume) this.#volume.gain.value = muted ? 0 : 1;
  }

  get quiet() { return this.#pieces.size === 0; }

  add(samples) {
    if (!samples.length || !this.#context) return;
    const buffer = this.#context.createBuffer(1, samples.length, ANSWER_RATE);
    buffer.copyToChannel(Float32Array.from(samples, (v) => v / 32768), 0);
    const piece = this.#context.createBufferSource();
    piece.buffer = buffer;
    piece.connect(this.#volume);
    const start = Math.max(this.#end, this.#context.currentTime + 0.03);
    piece.start(start);
    this.#end = start + buffer.duration;
    this.#pieces.add(piece);
    piece.onended = () => { this.#pieces.delete(piece); this.onQuiet(); };
  }

  /** Runs something when everything queued so far has been heard. */
  after(action) {
    const wait = Math.max(0, this.#end - (this.#context?.currentTime ?? 0)) * 1000;
    const timer = setTimeout(() => { this.#timers.delete(timer); action(); }, wait);
    this.#timers.add(timer);
  }

  stop() {
    for (const piece of this.#pieces) { piece.onended = null; piece.stop(); }
    this.#pieces.clear();
    this.#timers.forEach(clearTimeout);
    this.#timers.clear();
    this.#end = 0;
  }

  close() {
    this.stop();
    this.#context?.close();
    this.#context = null;
  }
}

function resample(input, from, to) {
  if (from === to) return input;
  const ratio = from / to;
  return Float32Array.from({ length: Math.floor(input.length / ratio) }, (_, i) => {
    const first = Math.floor(i * ratio);
    const last = Math.max(first + 1, Math.min(input.length, Math.floor((i + 1) * ratio)));
    let sum = 0;
    for (let j = first; j < last; j += 1) sum += input[j];
    return sum / (last - first);
  });
}

/** Records from start() to stop() and hands over the sound as it goes, at 16 kHz unless asked otherwise. */
export class Microphone {
  #opening = null;
  #context = null;
  #stream = null;
  #node = null;
  #onSound = null;
  #onEnd = null;

  constructor({ rate = QUESTION_RATE, echoCancellation = true } = {}) {
    this.rate = rate;
    this.echoCancellation = echoCancellation;
  }

  get isOpen() { return this.#node !== null; }

  open() {
    this.#opening ??= this.#open().catch((err) => { this.close(); throw err; });
    return this.#opening;
  }

  async #open() {
    if (!navigator.mediaDevices) throw new DOMException('', 'NotFoundError'); // not https or localhost
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: { channelCount: 1, echoCancellation: this.echoCancellation, noiseSuppression: true, autoGainControl: true },
    });
    this.#stream = stream;
    const context = new AudioContext();
    this.#context = context;
    await context.audioWorklet.addModule('/mic.js');
    this.#node = new AudioWorkletNode(context, 'mic', { numberOfOutputs: 0 });
    this.#node.port.onmessage = ({ data }) => {
      if (data === 'end') this.#onEnd?.();
      else this.#onSound?.(resample(data, context.sampleRate, this.rate));
    };
    context.createMediaStreamSource(stream).connect(this.#node);
  }

  async start(onSound) {
    await this.open();
    if (this.#context.state === 'suspended') await this.#context.resume();
    this.#onSound = onSound;
  }

  /** Stops, after handing over the last piece. */
  async stop() {
    if (!this.#onSound) return;
    await new Promise((resolve) => {
      this.#onEnd = resolve;
      this.#node.port.postMessage('flush');
      setTimeout(resolve, FLUSH_MS);
    });
    this.#onSound = null;
  }

  close() {
    this.#opening = null;
    this.#onSound = null;
    this.#stream?.getTracks().forEach((track) => track.stop());
    this.#context?.close();
    this.#stream = null;
    this.#context = null;
    this.#node = null;
  }
}
