import { AnswerPlayer, captionAt, micProblem, Microphone } from './sound.js';

const RETRY_MS = 1500;
const TAIL_MS = 150; // keeps the end of the last word when the button is let go
const BACK_UP_S = 1.5; // the talk picks up a little before the place where it stopped
const SILENT_SLIDE_MS = 6000;
const SIGN_MS = 4000;
const TICK_MS = 100;
const PROBLEM = /^(Didn't|Couldn't|Still)/;
const HEARTBEAT_MS = 5000; // keeps the viewers' narration in step
const BUSY = ['listening', 'thinking', 'answering'];

/**
 * One live talk in this browser. Phases: waiting, presenting, paused, listening, thinking, answering,
 * questions (waiting for the next one) and done. The page reads `state` and calls the methods.
 * People watching by link follow this page: it sends them what it shows, and the server passes on their
 * questions. `asker` is the viewer whose question it is, or null for the presenter's own.
 */
export class Talk {
  #listeners = new Set();
  #socket = null;
  #narration = new Audio();
  #answer = new AnswerPlayer(() => this.#checkAnswered());
  #mic = new Microphone();
  #timers = {};
  #stoppedAt = null; // { slide, time, paused } where the narration was interrupted
  #guestCameIn = null; // the phase a viewer's question interrupted
  #playing = 0; // the question whose answer viewers may still be hearing
  #seen = 0; // the last question this page knows of
  #sharing = false;
  #reachedEnd = false;
  #question = 0; // the question whose answer is wanted; anything about another one is ignored
  #lastQuestion = Date.now() % 2 ** 31; // so that a reopened page never reuses a number
  #allSent = true;
  #holding = false;
  #closed = false;

  constructor(deck) {
    this.deck = deck;
    this.state = {
      phase: 'waiting', slide: 1, part: 0, caption: '', question: '', sign: null, notice: '', returnTo: null, asker: null,
      link: 'connecting', presenter: { state: 'unknown' }, token: null, signedInOnly: false, viewers: [], members: [], asking: null, line: [], log: [],
    };
    this.#narration.onended = () => this.#slideFinished();
    this.#narration.onerror = () => {
      if (this.state.phase === 'presenting') this.#set({ phase: 'paused', notice: 'The narration couldn’t be played. Press Play to try again.' });
    };
  }

  subscribe = (listener) => { this.#listeners.add(listener); return () => this.#listeners.delete(listener); };
  snapshot = () => this.state;
  #set(change) {
    this.state = { ...this.state, ...change };
    this.#listeners.forEach((listener) => listener());
    if (['phase', 'slide', 'question', 'sign', 'asker'].some((key) => key in change)) this.#share();
  }

  /** Sends viewers what this page shows, once per batch of changes. */
  #share() {
    if (this.#sharing) return;
    this.#sharing = true;
    queueMicrotask(() => {
      this.#sharing = false;
      const { phase, slide, question, sign, asker } = this.state;
      const time = this.#info().seconds ? this.#narration.currentTime : null;
      this.#send({ type: 'view', view: { phase, slide, time, question, sign, asker: asker?.name ?? null, playing: this.#playing, qid: this.#seen } });
    });
  }

  get canAsk() { return this.state.link === 'open' && this.state.presenter.state === 'ready'; }

  // ---- Connection ----

  connect() {
    this.#closed = false;
    clearTimeout(this.#timers.retry);
    const socket = new WebSocket(`${window.location.origin.replace(/^http/, 'ws')}/api/presentations/${this.deck.id}/talk`);
    socket.binaryType = 'arraybuffer';
    this.#socket = socket;
    socket.onopen = () => {
      this.#set({ link: 'open' });
      clearInterval(this.#timers.heartbeat);
      this.#timers.heartbeat = setInterval(() => { if (this.state.phase === 'presenting') this.#share(); }, HEARTBEAT_MS);
      this.#share();
      if (this.state.phase !== 'waiting') this.#send({ type: 'started' });
    };
    socket.onmessage = ({ data }) => {
      if (this.#socket !== socket) return;
      if (typeof data === 'string') this.#receive(JSON.parse(data));
      else this.#receiveSound(data);
    };
    socket.onclose = ({ reason }) => {
      if (this.#socket !== socket || this.#closed) return;
      this.#socket = null;
      const final = ['taken', 'busy'].includes(reason);
      this.#set({ link: final ? reason : 'lost', presenter: { state: 'unknown' } });
      this.#giveUpQuestion();
      if (reason === 'taken' && this.state.phase === 'presenting') this.togglePlay();
      if (!final) this.#timers.retry = setTimeout(() => this.connect(), RETRY_MS);
    };
  }

  /** Leaves the page. With `end`, the presenter also unloads its models straight away. */
  close({ end = false } = {}) {
    if (end) this.#send({ type: 'end' });
    this.#closed = true;
    this.#holding = false;
    Object.values(this.#timers).forEach(clearTimeout);
    this.#narration.pause();
    this.#answer.close();
    this.#mic.close();
    this.#socket?.close();
    this.#socket = null;
  }

  #send(message) {
    if (this.#socket?.readyState !== WebSocket.OPEN) return;
    this.#socket.send(message instanceof Float32Array ? message : JSON.stringify(message));
  }

  limitViewers(value) { this.#send({ type: 'signed_in_only', value }); }

  retryPresenter() { this.#send({ type: 'retry' }); }

  #receive(message) {
    if (message.type === 'presenter') {
      const { type, ...presenter } = message;
      this.#set({ presenter });
      if (presenter.state !== 'ready') this.#giveUpQuestion();
      return;
    }
    if (message.type === 'link') { this.#set({ token: message.token, signedInOnly: message.signedInOnly }); return; }
    if (message.type === 'history') { this.#set({ log: message.turns }); return; }
    if (message.type === 'people') { this.#set({ viewers: message.viewers, members: message.members, asking: message.asking, line: message.line }); return; }
    if (message.type === 'guest') { this.#hearGuest(message); return; }
    if (message.type === 'turn') { this.#set({ log: [message, ...this.state.log] }); return; }
    if (message.qid !== this.#question) return;
    if (message.type === 'transcript') this.#set({ question: message.text });
    else if (message.type === 'say') this.#answer.after(() => this.#set({ caption: message.text }));
    else if (message.type === 'slide') this.#showAnswerSlide(message);
    else if (message.type === 'resume') this.#resumeAsAsked();
    else if (message.type === 'answer_end') { this.#allSent = true; this.#checkAnswered(); }
    else if (message.type === 'error' || (message.type === 'status' && PROBLEM.test(message.text))) this.#failQuestion(message.text);
  }

  #receiveSound(data) {
    if (new DataView(data).getUint32(0, true) !== this.#question) return;
    if (this.state.phase === 'thinking') this.#set({ phase: 'answering' });
    this.#answer.add(new Int16Array(data, 4));
  }

  #showAnswerSlide({ n, action }) {
    if (action === 'next_slide' || action === 'previous_slide') {
      if (this.state.asker) { this.#set({ notice: 'Only the presenter can change slides.' }); return; }
      this.#stoppedAt = null;
      this.#present(n);
    } else if (n !== this.state.slide) {
      this.#show(n);
      this.#sign('jump', `Jumped to slide ${n} to answer`);
    }
  }

  // ---- Slides and narration ----

  start() {
    this.#answer.unlock();
    this.#mic.open().catch((err) => this.#showMicProblem(err));
    this.#send({ type: 'started' });
    this.#present(1);
  }

  #show(n) {
    const slide = Math.max(1, Math.min(this.deck.slides.length, n));
    this.#set({ slide, part: 0, sign: slide === this.state.slide ? this.state.sign : null });
  }

  #present(n, from = 0) {
    this.#stopAnswer();
    this.#reachedEnd = false;
    this.#stoppedAt = null;
    this.#show(n);
    this.#set({ phase: 'presenting', notice: '', question: '', returnTo: null, asker: null });
    if (this.#info().seconds) {
      this.#narration.src = `/api/presentations/${this.deck.id}/slides/${this.state.slide}/audio`;
      this.#narration.currentTime = from;
    }
    this.#play();
  }

  #info() { return this.deck.slides[this.state.slide - 1]; }

  #play() {
    this.#set({ phase: 'presenting' });
    if (!this.#info().seconds) {
      this.#timers.silent = setTimeout(() => this.#slideFinished(), SILENT_SLIDE_MS);
      return;
    }
    this.#timers.tick = setInterval(() => this.#tick(), TICK_MS);
    this.#narration.play().catch((err) => {
      // AbortError only means that something else was started first.
      if (err.name !== 'AbortError' && this.state.phase === 'presenting') { this.#hush(); this.#set({ phase: 'paused' }); }
    });
  }

  #hush() {
    this.#narration.pause();
    clearInterval(this.#timers.tick);
    clearTimeout(this.#timers.silent);
  }

  #tick() {
    const { currentTime, duration } = this.#narration;
    this.#set({ part: duration ? currentTime / duration : 0, caption: captionAt(this.#info(), currentTime) });
  }

  #slideFinished() {
    if (this.state.phase !== 'presenting') return;
    this.#hush();
    if (this.state.slide < this.deck.slides.length) { this.#present(this.state.slide + 1); return; }
    this.#reachedEnd = true;
    this.#set({ phase: 'done', caption: '' });
  }

  togglePlay() {
    const { phase } = this.state;
    if (phase === 'presenting') { this.#hush(); this.#set({ phase: 'paused' }); }
    else if (phase === 'paused') { this.#set({ notice: '' }); this.#play(); }
    else if (phase === 'questions') this.resume();
    else if (phase === 'done') this.#present(1);
  }

  goTo(n) {
    const { phase } = this.state;
    if (phase === 'waiting' || this.#holding || n < 1 || n > this.deck.slides.length) return;
    this.#releaseGuest();
    this.#hush();
    if (phase === 'presenting' || phase === 'paused') { this.#present(n); return; }
    this.#stopAnswer();
    this.#reachedEnd = false;
    this.#stoppedAt = null;
    this.#show(n);
    this.#set({ phase: 'questions', question: '', returnTo: n, asker: null });
  }

  step(by) { this.goTo(this.state.slide + by); }

  /** Goes back to where the talk was interrupted. */
  resume() {
    if (['waiting', 'presenting', 'paused'].includes(this.state.phase) || this.#holding) return;
    this.#releaseGuest();
    if (this.#reachedEnd && !this.#stoppedAt) {
      this.#stopAnswer();
      this.#set({ phase: 'done', question: '', notice: '', returnTo: null, asker: null });
      return;
    }
    const { slide, time } = this.#stoppedAt ?? { slide: this.state.slide, time: 0 };
    const moved = slide !== this.state.slide;
    this.#present(slide, Math.max(0, time - BACK_UP_S));
    if (moved) this.#sign('back', `Back to slide ${slide}, where we left off`);
  }

  #sign(kind, text) {
    clearTimeout(this.#timers.sign);
    this.#set({ sign: { kind, text } });
    this.#timers.sign = setTimeout(() => this.#set({ sign: null }), SIGN_MS);
  }

  // ---- Questions ----

  #interrupt() {
    this.#stopAnswer();
    this.#answer.unlock();
    const { phase, slide } = this.state;
    if (phase === 'presenting' || phase === 'paused') {
      this.#stoppedAt = { slide, time: this.#info().seconds ? this.#narration.currentTime : 0, paused: phase === 'paused' };
      this.#hush();
    }
    this.#set({ caption: '', question: '', notice: '', returnTo: this.#reachedEnd ? null : this.#stoppedAt?.slide ?? slide });
  }

  #mayAsk() {
    if (this.state.phase === 'waiting') return false;
    if (this.canAsk) return true;
    this.#set({ notice: this.state.presenter.state === 'loading' ? 'The presenter is still loading its models. Try again in a moment.' : 'The presenter isn’t connected, so it can’t answer yet.' });
    return false;
  }

  async holdStart() {
    if (this.#holding || (this.state.phase === 'listening' && !this.state.asker) || !this.#mayAsk()) return;
    this.#holding = true;
    this.#interrupt();
    this.#set({ phase: 'listening', asker: null });
    this.#send({ type: 'ptt_start', slide: this.state.slide });
    try {
      await this.#mic.start((sound) => this.#send(sound));
    } catch (err) {
      this.#holding = false;
      this.#waitForQuestion('');
      this.#showMicProblem(err);
    }
  }

  async holdEnd() {
    if (!this.#holding) return;
    this.#holding = false;
    await new Promise((resolve) => { setTimeout(resolve, TAIL_MS); });
    await this.#mic.stop();
    if (this.state.phase !== 'listening') return; // the connection was lost meanwhile
    this.#askNow({ type: 'ptt_end' });
  }

  ask(text) {
    if (this.#holding || !this.#mayAsk()) return false;
    this.#interrupt();
    this.#set({ question: text, asker: null });
    this.#askNow({ type: 'ask_text', text });
    return true;
  }

  #askNow(message) {
    this.#lastQuestion += 1;
    this.#think(this.#lastQuestion);
    this.#send({ ...message, slide: this.state.slide, qid: this.#question });
  }

  #think(qid) {
    this.#question = qid;
    this.#playing = qid;
    this.#seen = qid;
    this.#allSent = false;
    this.#set({ phase: 'thinking' });
  }

  #showMicProblem(err) {
    if (!this.#closed) this.#set({ notice: micProblem(err) });
  }

  // ---- Questions from viewers. The server has already decided whose turn it is. ----

  #hearGuest({ stage, asker, qid, text }) {
    const mine = BUSY.includes(this.state.phase) && !this.state.asker;
    if (mine) return; // both asked at the same moment, and the presenter goes first
    if (stage === 'cancelled') {
      if (this.state.asker && this.state.phase === 'listening') this.#failQuestion('');
      return;
    }
    if (stage === 'listening' || text !== undefined) {
      this.#guestCameIn = this.state.phase;
      this.#interrupt();
      this.#set({ phase: 'listening', asker, question: text ?? '' });
    }
    if (stage === 'thinking' && this.state.phase === 'listening') this.#think(qid);
  }

  #releaseGuest() {
    if (this.state.phase === 'listening' && this.state.asker) this.#send({ type: 'release' });
  }

  /** Nothing could be heard or answered. A viewer's slip must not leave the talk standing still. */
  #failQuestion(notice) {
    if (this.state.asker && this.#guestCameIn === 'presenting') {
      this.#set({ phase: 'questions' });
      this.resume();
    } else this.#waitForQuestion(notice);
  }

  /** Somebody said that there are no more questions. */
  #resumeAsAsked() {
    // Only the presenter can end a pause they made themselves.
    if (this.state.asker && this.#stoppedAt?.paused) this.#waitForQuestion('');
    else this.resume();
  }

  #stopAnswer() {
    this.#question = 0;
    this.#playing = 0;
    this.#allSent = true;
    this.#answer.stop();
    this.#set({ caption: '' });
  }

  #checkAnswered() {
    if (this.#allSent && this.#answer.quiet && ['thinking', 'answering'].includes(this.state.phase)) {
      const heard = this.#question;
      this.#waitForQuestion(this.state.notice);
      this.#playing = heard; // viewers are a moment behind and may still be listening
    }
  }

  #waitForQuestion(notice) {
    this.#stopAnswer();
    this.#set({ phase: 'questions', question: '', notice, asker: null });
  }

  #giveUpQuestion() {
    if (!BUSY.includes(this.state.phase)) return;
    this.#holding = false;
    this.#mic.stop();
    this.#waitForQuestion('The connection to the presenter was lost, so that question wasn’t finished. Ask it again in a moment.');
  }
}
