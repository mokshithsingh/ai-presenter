import { AnswerPlayer, captionAt, micProblem, Microphone } from './sound.js';

const RETRY_MS = 1500;
const GONE_MS = 20_000; // after a restart, the link only works once the presenter's page is back
const TAIL_MS = 150;
const TICK_MS = 100;
const DRIFT_S = 1; // how far the narration may be from the presenter's before it is moved
const LAST_WORDS_S = 1.5; // a slide's last words are finished before the next slide is shown

/** Tells the server that this is the same person after a reload. It lasts as long as the tab. */
function tabKey() {
  const made = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join('');
  try {
    const key = sessionStorage.getItem('lectern-tab') ?? made();
    sessionStorage.setItem('lectern-tab', key);
    return key;
  } catch { return undefined; } // the browser keeps nothing for this page
}

/** One person watching a talk by link. It follows what the presenter's page shows, and can ask questions. */
export class Viewer {
  #listeners = new Set();
  #socket = null;
  #narration = new Audio();
  #answer = new AnswerPlayer(() => {});
  #mic = new Microphone();
  #timers = {};
  #loaded = 0; // the slide whose narration is loaded
  #playing = 0; // the question whose answer may be played
  #goneSince = 0;
  #holding = false;
  #closed = false;
  #name = '';

  constructor(token, deck) {
    this.deck = deck;
    this.path = `/api/watch/${token}`;
    this.state = {
      phase: 'waiting', slide: 1, part: 0, caption: '', question: '', sign: null, asker: null, notice: '',
      link: 'closed', id: null, room: { watching: 0, ready: false, hosted: false, asking: null, place: 0 }, muted: false, blocked: false,
    };
  }

  subscribe = (listener) => { this.#listeners.add(listener); return () => this.#listeners.delete(listener); };
  snapshot = () => this.state;
  #set(change) {
    this.state = { ...this.state, ...change };
    this.#listeners.forEach((listener) => listener());
  }

  /** Must be called from a click, or the browser keeps the talk silent. */
  join(name) {
    this.#name = name;
    this.#closed = false;
    this.#answer.unlock();
    this.#connect();
  }

  #connect() {
    const socket = new WebSocket(`${window.location.origin.replace(/^http/, 'ws')}${this.path}/live`);
    socket.binaryType = 'arraybuffer';
    this.#socket = socket;
    this.#set({ link: this.state.id ? 'lost' : 'connecting' });
    socket.onopen = () => this.#send({ type: 'join', name: this.#name, key: tabKey() });
    socket.onmessage = ({ data }) => {
      if (typeof data === 'string') this.#receive(JSON.parse(data));
      else this.#receiveSound(data);
    };
    socket.onclose = async ({ reason }) => {
      if (this.#closed || this.#socket !== socket) return;
      this.#socket = null;
      this.#hush();
      this.#answer.stop();
      this.#letGo();
      if (['ended', 'full', 'name', 'signin'].includes(reason)) { this.#set({ link: reason }); return; }
      this.#set({ link: 'lost' });
      // A refused connection doesn't say why, so ask whether the talk is still on.
      const gone = await fetch(this.path).then((res) => res.status === 404, () => false);
      if (this.#closed) return;
      this.#goneSince = gone ? this.#goneSince || Date.now() : 0;
      if (gone && Date.now() - this.#goneSince > GONE_MS) this.#set({ link: 'ended' });
      else this.#timers.retry = setTimeout(() => this.#connect(), RETRY_MS);
    };
  }

  close() {
    this.#closed = true;
    this.#holding = false;
    Object.values(this.#timers).forEach(clearTimeout);
    this.#narration.pause();
    this.#answer.close();
    this.#mic.close();
    this.#socket?.close();
  }

  #send(message) {
    if (this.#socket?.readyState !== WebSocket.OPEN) return;
    this.#socket.send(message instanceof Float32Array ? message : JSON.stringify(message));
  }

  #receive(message) {
    const { type, ...rest } = message;
    if (type === 'joined') { this.#goneSince = 0; this.#set({ link: 'open', id: rest.id }); }
    else if (type === 'view') this.#follow(rest);
    else if (type === 'notice') { this.#letGo(); this.#notify(rest.text); }
    else if (type === 'say' && rest.qid === this.#playing) this.#answer.after(() => this.#set({ caption: rest.text }));
    else if (type === 'room') {
      this.#set({ room: rest });
      if (!rest.hosted) this.#hush();
      // Pressed while somebody else was quicker: wait in line instead of recording.
      if (rest.place) this.#letGo();
    }
  }

  #receiveSound(data) {
    if (new DataView(data).getUint32(0, true) === this.#playing) this.#answer.add(new Int16Array(data, 4));
  }

  // ---- Following the presenter ----

  #follow(view) {
    clearTimeout(this.#timers.follow);
    const { duration, currentTime, paused } = this.#narration;
    const left = duration - currentTime;
    const goesOn = view.phase === 'presenting' || view.phase === 'done';
    if (goesOn && !paused && left > 0 && left < LAST_WORDS_S && (view.phase === 'done' || view.slide === this.#loaded + 1)) {
      const at = Date.now();
      this.#timers.follow = setTimeout(() => this.#follow({ ...view, time: view.time === null ? null : view.time + (Date.now() - at) / 1000 }), left * 1000 + 50);
      return;
    }
    const { phase, slide, time, question, sign, asker, playing } = view;
    if (playing !== this.#playing) {
      this.#playing = playing;
      this.#answer.stop();
    }
    this.#set({ phase, slide, question, sign, asker, ...(['answering', 'questions'].includes(phase) ? {} : { caption: '' }) });
    if (phase === 'questions') this.#answer.after(() => this.#set({ caption: '' }));
    if (phase === 'presenting' && time !== null) this.#narrate(slide, time);
    else {
      this.#hush();
      if (phase === 'paused' && time !== null) this.#set({ caption: captionAt(this.deck.slides[slide - 1], time) });
      else this.#loaded = 0;
    }
  }

  #narrate(slide, time) {
    const audio = this.#narration;
    if (this.#loaded !== slide) {
      this.#loaded = slide;
      audio.src = `${this.path}/slides/${slide}/audio`;
      audio.currentTime = time;
    } else if (Math.abs(audio.currentTime - time) > DRIFT_S || audio.paused) audio.currentTime = time;
    if (audio.ended && time >= audio.duration) return;
    clearInterval(this.#timers.tick);
    this.#timers.tick = setInterval(() => this.#tick(), TICK_MS);
    this.#tick();
    audio.play().then(
      () => this.#set({ blocked: false }),
      (err) => { if (err.name === 'NotAllowedError') this.#set({ blocked: true }); },
    );
  }

  #tick() {
    const { currentTime, duration } = this.#narration;
    this.#set({ part: duration ? currentTime / duration : 0, caption: captionAt(this.deck.slides[this.#loaded - 1], currentTime) });
  }

  #hush() {
    clearInterval(this.#timers.tick);
    this.#narration.pause();
  }

  toggleSound() {
    const muted = !this.state.muted && !this.state.blocked;
    this.#answer.unlock();
    this.#answer.mute(muted);
    this.#narration.muted = muted;
    if (this.state.blocked) this.#narration.play().catch(() => {});
    this.#set({ muted, blocked: false });
  }

  // ---- Asking ----

  /** What asking would do now: ask, wait (somebody else has the floor), mine (already asking) or off. */
  get turn() {
    const { room, id, phase, link } = this.state;
    if (link !== 'open' || !room.ready || !room.hosted || phase === 'waiting') return 'off';
    if (room.asking?.id === id) return room.asking.stage === 'offered' ? 'ask' : 'mine';
    return room.asking || room.place || ['listening', 'thinking', 'answering'].includes(phase) ? 'wait' : 'ask';
  }

  async holdStart() {
    if (this.#holding || ['off', 'mine'].includes(this.turn)) return;
    this.#set({ notice: '' });
    if (this.turn === 'wait') { this.#send({ type: 'ask_start' }); return; }
    this.#holding = true;
    const wasOpen = this.#mic.isOpen;
    try {
      await this.#mic.open();
      if (!this.#holding) {
        if (!wasOpen) this.#notify('Your microphone is ready. Hold the button again and speak.');
        return;
      }
      this.#send({ type: 'ask_start' });
      this.#hush();
      await this.#mic.start((sound) => this.#send(sound));
      if (!this.#holding) this.#mic.stop();
    } catch (err) {
      this.#holding = false;
      this.#notify(micProblem(err));
    }
  }

  async holdEnd() {
    if (!this.#holding) return;
    this.#holding = false;
    if (!this.#mic.isOpen) return; // still asking for permission
    await new Promise((resolve) => { setTimeout(resolve, TAIL_MS); });
    await this.#mic.stop();
    this.#send({ type: 'ask_end' });
  }

  #letGo() {
    if (!this.#holding) return;
    this.#holding = false;
    this.#mic.stop();
  }

  ask(text) {
    if (['off', 'mine'].includes(this.turn)) return false;
    this.#set({ notice: '' });
    this.#send({ type: 'ask_text', text });
    return true;
  }

  leaveLine() { this.#send({ type: 'leave_line' }); }

  #notify(notice) {
    clearTimeout(this.#timers.notice);
    this.#set({ notice });
    this.#timers.notice = setTimeout(() => this.#set({ notice: '' }), 8000);
  }
}
