import { createHmac } from 'node:crypto';
import { WebSocketServer } from 'ws';
import { createRoom } from './room.js';
import { randomToken, sameText } from './security.js';

const PRESENTER_PATH = '/api/presenter';
const TALK_PATH = /^\/api\/presentations\/([0-9a-f-]{36})\/talk$/;
const WATCH_PATH = /^\/api\/watch\/([\w-]{43})\/live$/;
const GRACE_MS = 120_000; // how long the models stay loaded after the talk page goes away
const PING_MS = 25_000;
const JOIN_MS = 10_000;
const VIEWER_NAME = 40;
const STOP_MS = 40_000; // the laptop needs a few seconds to stop a preparation and unload the models
const MAX_TEXT = 1_000;
const MAX_MESSAGE = 4 * 1024 * 1024;
const MAX_VIEWER_MESSAGE = 128 * 1024;
// For each internet address. A whole classroom can share one, so these only stop a flood.
const MAX_TRIES = 300; // new connections in a minute
const MAX_OPEN = 120; // connections at the same time

/** The key the laptop's presenter shows. Made from the app's secret unless one is set. */
export const presenterKey = ({ secret, presenterKey: own }) => own
  || createHmac('sha256', secret).update('presenter-link').digest('hex');

/** present.py says nothing about which question an event belongs to, so this knows when one is finished. */
function finishes(event) {
  if (event.type === 'turn' || event.type === 'error') return true;
  if (event.type === 'answer_end') return event.spoken === undefined; // the reply to a bare "yes"
  return event.type === 'status' && /^(Didn't|Couldn't|Still)/.test(event.text);
}

/**
 * Joins the two ends of a live talk: the talk page in a browser, and the Python presenter, which
 * connects from the laptop (presenter/link.py). One talk runs at a time, because there is one GPU.
 * The laptop also prepares uploaded presentations, one after the other. A talk always goes first: the
 * preparation stops for it, and carries on where it was once the talk has ended.
 * People watching by link are in the talk's room (room.js).
 */
export function createTalks({ config, db, accounts, library, voices, readSession, readWatchSession, graceMs = GRACE_MS, room: roomOptions, maxTries = MAX_TRIES, maxOpen = MAX_OPEN }) {
  const sockets = new WebSocketServer({ noServer: true, maxPayload: MAX_MESSAGE });
  const viewerSockets = new WebSocketServer({ noServer: true, maxPayload: MAX_VIEWER_MESSAGE });
  const everySocket = () => [...sockets.clients, ...viewerSockets.clients];
  const tries = new Map(); // address -> new connections in this minute
  const forgetting = setInterval(() => tries.clear(), 60_000);
  forgetting.unref();
  const key = presenterKey(config);
  let stopping = false;
  let presenter = null; // the laptop's connection
  let status = { state: 'offline' }; // offline, idle, loading, ready or failed
  let talk = null; // { presentationId, userId, dir, browser, id, token, room, waiting, askers, timer }

  let job = null; // what the laptop is preparing: { id, dir, name, step, part }
  let looking = false;
  const stops = new Map(); // folders whose preparation is being stopped, and who waits for that

  const send = (socket, message) => {
    if (socket?.readyState === 1) socket.send(typeof message === 'string' || Buffer.isBuffer(message) ? message : JSON.stringify(message));
  };

  function setStatus(next) {
    status = next;
    send(talk?.browser, { type: 'presenter', ...status });
    talk?.room.setReady(status.state === 'ready');
  }

  async function openDeck() {
    if (!presenter || !talk) return;
    const mine = talk;
    const laptop = presenter;
    talk.waiting = [];
    talk.askers.clear();
    job = null; // the laptop stops it by itself
    setStatus({ state: 'loading' });
    try {
      const how = await voices.forTalk(mine.presentationId);
      if (talk === mine && presenter === laptop) send(laptop, { link: 'open', dir: mine.dir, ...how });
    } catch (err) {
      console.error('Could not open the deck:', err.message);
      if (talk === mine) setStatus({ state: 'failed', text: 'The voice of this presentation couldn’t be read.' });
    }
  }

  function endTalk() {
    if (!talk) return;
    clearTimeout(talk.timer);
    const { id, browser, room } = talk;
    talk = null;
    room.close();
    browser?.close(1000, 'ended');
    if (presenter) {
      send(presenter, { link: 'close' });
      status = { state: 'idle' };
    }
    voices.setFree(true);
    prepareNext();
    db.query('UPDATE talks SET ended_at = now(), view_token = NULL WHERE id = $1', [id]).catch(logFailure);
  }

  const logFailure = (err) => console.error('Could not save the talk:', err.message);

  /** The talk's row. After a restart of the server it is the same one, so the link for viewers still works. */
  async function openRecord(user, deck) {
    const { rows } = await db.query(
      `SELECT id, view_token AS token, signed_in_only AS "signedInOnly" FROM talks
       WHERE user_id = $1 AND presentation_id = $2 AND ended_at IS NULL AND view_token IS NOT NULL
         AND opened_at > now() - interval '12 hours'
       ORDER BY opened_at DESC LIMIT 1`, [user.id, deck.id]);
    if (rows[0]) return rows[0];
    const token = randomToken();
    const made = await db.query(
      'INSERT INTO talks (presentation_id, user_id, view_token) VALUES ($1, $2, $3) RETURNING id', [deck.id, user.id, token]);
    return { id: made.rows[0].id, token, signedInOnly: false };
  }

  const markStarted = (current) => db.query('UPDATE talks SET started_at = COALESCE(started_at, now()) WHERE id = $1', [current.id]);

  async function saveQuestion(current, turn, asker) {
    if (!turn.answer) return; // "next slide" and "no, carry on" are not questions
    const { timings = {} } = turn;
    await db.query(
      `INSERT INTO questions (talk_id, question, opener, answer, from_slide, slide, note, first_seconds, timings,
         asker_name, asker_email)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
      [current.id, turn.question, turn.opener || null, turn.answer, turn.from, turn.slide,
        turn.note || null, timings.opener_s ?? timings.first_speech_s ?? null, JSON.stringify(timings),
        asker?.name ?? null, asker?.email ?? null],
    );
  }

  /** The questions so far, as the talk page shows them, so that reloading it doesn't empty the log. */
  async function history(id) {
    const { rows } = await db.query(
      `SELECT q.id, q.question, q.opener, q.answer, q.from_slide AS "from", q.slide, q.note, q.timings, q.asked_at AS at,
         q.asker_name AS name, q.asker_email AS email
       FROM questions q WHERE q.talk_id = $1 ORDER BY q.id DESC`, [id]);
    return rows.map(({ name, email, ...turn }) => ({ ...turn, asker: name ? { name, email } : null }));
  }

  // ---- Preparing uploaded presentations ----

  const logJob = (err) => console.error('Preparing failed:', err.message);

  /** Starts the next preparation if the laptop has nothing else to do. */
  async function prepareNext() {
    const free = () => presenter?.canPrepare && !talk && !job && !stopping;
    if (!free() || looking) return;
    looking = true;
    try {
      const next = await library.preparing.next();
      const how = next && await voices.toPrepare(next.id);
      if (!next || !free()) return;
      job = { ...next, step: null, part: 0 };
      send(presenter, { link: 'prepare', dir: job.dir, title: job.name, ...how });
    } catch (err) {
      console.error('Could not look for something to prepare:', err.message);
    } finally { looking = false; }
  }

  async function finishJob(message) {
    job ??= { dir: message.dir }; // nothing else starts until this one is written down
    const row = await library.preparing.find(message.dir);
    if (row) {
      if (message.link === 'prepared') {
        await library.preparing.done(row);
        if (row.isNew) await voices.useIfAny(row.ownerId, row.id);
      } else await library.preparing.failed(row, String(message.text ?? '').slice(0, MAX_TEXT) || 'The preparation stopped.');
    }
    if (job?.dir === message.dir) job = null;
    await prepareNext();
  }

  /** The laptop has connected, and may have been preparing something all along. */
  async function resumeJob(socket, running) {
    const dirs = await library.preparing.all();
    if (presenter !== socket) return;
    send(socket, { link: 'keep', dirs });
    if (running && !talk) {
      const row = await library.preparing.find(running.dir);
      if (presenter !== socket || talk) return;
      if (row) job = { ...row, step: running.step, part: running.part };
      else send(socket, { link: 'stop', dir: running.dir }); // it was deleted meanwhile
    }
    await prepareNext();
  }

  /** Resolves once the laptop no longer works on this presentation. */
  function stopJob(id) {
    if (job?.id !== id || !presenter) return Promise.resolve();
    const { dir } = job;
    return new Promise((resolve) => {
      const timer = setTimeout(done, STOP_MS);
      function done() { clearTimeout(timer); stops.delete(dir); if (job?.dir === dir) job = null; resolve(); }
      stops.set(dir, done);
      send(presenter, { link: 'stop', dir });
    });
  }

  /** Tells the laptop to throw away its copies of what was deleted. */
  async function forget() {
    const laptop = presenter;
    if (laptop?.canPrepare) send(laptop, { link: 'keep', dirs: await library.preparing.all() });
  }

  /** What to show about a presentation that is being prepared: how far it is, or what it waits for. */
  function progressOf(id) {
    if (job?.id === id) return { step: job.step, part: job.part };
    if (!presenter?.canPrepare) return { waitingFor: 'laptop' };
    return { waitingFor: talk ? 'talk' : 'turn' };
  }

  // ---- The laptop's side ----

  function joinPresenter(socket) {
    presenter?.close(1000, 'replaced');
    presenter = socket;
    job = null;
    console.log('The presenter is connected.');
    status = { state: 'idle' };

    socket.on('message', (data, isBinary) => {
      if (presenter !== socket) return;
      if (isBinary) { // a piece of speech
        send(talk?.browser, data);
        talk?.room.hear(data);
        return;
      }
      const message = JSON.parse(data);
      if (message.relay) relay(message.relay);
      else if (message.link === 'hello') {
        voices.connect((m) => send(socket, m), { canSpeak: message.voices === true });
        // It may still have a deck open from before a dropped connection.
        if (talk) openDeck();
        else if (message.dir) send(socket, { link: 'close' });
        socket.canPrepare = message.prepares === true; // an older one can't
        if (socket.canPrepare) resumeJob(socket, message.job).catch(logJob);
      } else if (message.link === 'progress') {
        if (job?.dir === message.dir) Object.assign(job, { step: message.step, part: message.part });
      } else if (message.link === 'stopped') {
        stops.get(message.dir)?.();
      } else if (['prepared', 'not_prepared'].includes(message.link)) {
        finishJob(message).catch(logJob);
      } else if (message.job) {
        voices.hear(message);
      } else if (talk && message.dir === talk.dir) {
        if (message.link === 'opened') setStatus({ state: 'ready' });
        else if (message.link === 'failed') setStatus({ state: 'failed', text: message.text });
      }
    });
    socket.on('close', () => {
      if (presenter !== socket) return;
      presenter = null;
      voices.disconnect();
      job = null; // it goes on without this connection, and says so when it is back
      stops.forEach((done) => done());
      console.log('The presenter has disconnected.');
      setStatus({ state: 'offline' });
    });
  }

  function relay(event) {
    if (!talk) return;
    const qid = event.qid ?? talk.waiting[0];
    const asker = talk.askers.get(qid) ?? null;
    const message = { ...event, qid };
    if (event.type === 'turn') {
      Object.assign(message, { at: new Date(), asker: asker && { name: asker.name, email: asker.email } });
      saveQuestion(talk, event, asker).catch(logFailure);
    }
    send(talk.browser, message);
    talk.room.hear(message);
    if (finishes(event)) talk.askers.delete(talk.waiting.shift());
  }

  /** Passes a question on to present.py, and remembers whose it is. */
  function pass(current, message, asker) {
    if (Buffer.isBuffer(message)) { send(presenter, message); return; }
    if (message.qid) {
      current.waiting.push(message.qid);
      if (asker) current.askers.set(message.qid, asker);
    }
    send(presenter, { relay: message });
  }

  // ---- The browser's side ----

  const isTaken = (user) => talk && talk.userId !== user.id;

  function joinBrowser(socket, user, deck, record) {
    if (isTaken(user)) {
      send(socket, { type: 'busy' });
      socket.close(1000, 'busy');
      return;
    }
    if (talk && talk.presentationId !== deck.id) endTalk();
    if (talk) {
      clearTimeout(talk.timer);
      send(talk.browser, { type: 'taken' });
      talk.browser?.close(1000, 'taken');
      talk.browser = socket;
      send(socket, { type: 'presenter', ...status });
    } else {
      const made = { presentationId: deck.id, userId: user.id, dir: deck.dir, browser: socket, ...record, waiting: [], askers: new Map(), timer: null };
      made.room = createRoom({ ...roomOptions, toHost: (message) => send(made.browser, message), ask: (message, asker) => pass(made, message, asker) });
      talk = made;
      voices.setFree(false);
      if (presenter) openDeck(); else setStatus({ state: 'offline' });
    }
    const mine = talk;
    send(socket, { type: 'link', token: mine.token, signedInOnly: mine.signedInOnly });
    history(mine.id).then((turns) => send(socket, { type: 'history', turns })).catch(logFailure);
    mine.room.setHosted(true);

    socket.on('message', (data, isBinary) => {
      if (talk !== mine || mine.browser !== socket) return;
      if (isBinary) { // microphone sound
        if (status.state === 'ready' && data.length % 4 === 0) send(presenter, data);
        return;
      }
      const message = readMessage(data);
      if (message.type === 'started') markStarted(mine).catch(logFailure);
      else if (message.type === 'end') endTalk();
      else if (message.type === 'retry' && status.state === 'failed') openDeck();
      else if (message.type === 'signed_in_only') limitViewers(mine, message.value === true).catch(logFailure);
      else if (message.type === 'release') mine.room.hostReleases();
      else if (message.type === 'view' && isView(message.view)) mine.room.setView(message.view);
      else if (status.state === 'ready') askAsHost(mine, message);
    });
    socket.on('close', () => {
      if (stopping || talk !== mine || mine.browser !== socket) return;
      mine.browser = null;
      mine.room.setHosted(false);
      mine.timer = setTimeout(endTalk, graceMs);
    });
  }

  async function limitViewers(current, signedInOnly) {
    current.signedInOnly = signedInOnly;
    if (signedInOnly) current.room.keepSignedIn();
    send(current.browser, { type: 'link', token: current.token, signedInOnly });
    await db.query('UPDATE talks SET signed_in_only = $2 WHERE id = $1', [current.id, signedInOnly]);
  }

  function readMessage(data) {
    try { return JSON.parse(data) ?? {}; } catch { return {}; }
  }
  const isView = (view) => typeof view?.phase === 'string' && Number.isInteger(view.slide) && view.slide > 0;

  function askAsHost(current, { type, slide, qid, text }) {
    if (!Number.isInteger(slide) || slide < 1) return;
    if (type === 'ptt_start') {
      current.room.hostAsks();
      pass(current, { type, slide });
      return;
    }
    if (!['ptt_end', 'ask_text'].includes(type) || !Number.isInteger(qid) || qid < 1) return;
    const words = type === 'ask_text' ? String(text ?? '').trim().slice(0, MAX_TEXT) : undefined;
    if (words === '') return;
    if (type === 'ask_text') current.room.hostAsks();
    pass(current, { type, slide, qid, text: words });
  }

  // ---- People watching by link ----

  const byToken = (token) => (talk && sameText(token, talk.token) ? talk : null);

  function joinViewer(socket, person, current) {
    const { room } = current;
    let viewer = null;
    const slow = setTimeout(() => socket.close(1000, 'late'), JOIN_MS);
    socket.on('message', (data, isBinary) => {
      if (talk !== current) return;
      if (isBinary) { viewer?.sound(data); return; }
      const message = readMessage(data);
      if (viewer) { viewer.message(message); return; }
      if (message.type !== 'join') return;
      const name = (person?.name || String(message.name ?? '')).replace(/[\p{C}\s]+/gu, ' ').trim().slice(0, VIEWER_NAME);
      if (current.signedInOnly && !person) { socket.close(1000, 'signin'); return; }
      if (!name) { socket.close(1000, 'name'); return; }
      if (room.isFull) { socket.close(1000, 'full'); return; }
      clearTimeout(slow);
      const key = /^[\w-]{16,64}$/.test(message.key) ? message.key : undefined;
      viewer = room.join(socket, { name, email: person?.email, key });
    });
    socket.on('close', () => { clearTimeout(slow); if (talk === current) viewer?.leave(); });
  }

  // ---- Connecting ----

  const refuse = (socket, line) => socket.end(`HTTP/1.1 ${line}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);

  /** Behind a proxy, the last address in the list is the one that the proxy itself saw. */
  const addressOf = (req) => (config.trustProxy ? req.headers['x-forwarded-for']?.split(',').at(-1).trim() : null) || req.socket.remoteAddress;

  function tooMany(address) {
    const count = (tries.get(address) ?? 0) + 1;
    tries.set(address, count);
    return count > maxTries || everySocket().filter((ws) => ws.address === address).length >= maxOpen;
  }

  async function upgrade(req, socket, head) {
    socket.on('error', () => socket.destroy());
    try {
      const address = addressOf(req);
      if (tooMany(address)) return refuse(socket, '429 Too Many Requests');
      const { pathname } = new URL(req.url, 'http://x');
      if (pathname === PRESENTER_PATH) {
        if (!sameText(req.headers.authorization ?? '', `Bearer ${key}`)) return refuse(socket, '401 Unauthorized');
        return sockets.handleUpgrade(req, socket, head, (ws) => { watch(ws, address); joinPresenter(ws); });
      }
      const id = pathname.match(TALK_PATH)?.[1];
      const token = pathname.match(WATCH_PATH)?.[1];
      if (!id && !token) return refuse(socket, '404 Not Found');
      if (req.headers.origin !== config.origin) return refuse(socket, '403 Forbidden');
      if (token) {
        const person = await accounts.findWatcher(readSession(req), readWatchSession(req));
        const current = byToken(token);
        if (!current) return refuse(socket, '404 Not Found');
        return viewerSockets.handleUpgrade(req, socket, head, (ws) => { watch(ws, address); joinViewer(ws, person, current); });
      }
      const user = await accounts.findUser(readSession(req));
      if (!user) return refuse(socket, '401 Unauthorized');
      const deck = await library.forTalk(user.id, id);
      if (!deck) return refuse(socket, '404 Not Found');
      const record = isTaken(user) ? null : await openRecord(user, deck);
      return sockets.handleUpgrade(req, socket, head, (ws) => { watch(ws, address); joinBrowser(ws, user, deck, record); });
    } catch (err) {
      console.error('A live connection failed:', err.message);
      return refuse(socket, '500 Internal Server Error');
    }
  }

  function watch(ws, address) {
    ws.address = address;
    ws.alive = true;
    ws.on('pong', () => { ws.alive = true; });
    ws.on('error', (err) => console.error('Live connection error:', err.message));
  }
  const pinging = setInterval(() => {
    for (const ws of everySocket()) {
      if (!ws.alive) { ws.terminate(); continue; }
      ws.alive = false;
      ws.ping();
    }
  }, PING_MS);
  pinging.unref();

  return {
    attach: (server) => server.on('upgrade', upgrade),
    /** The talk that a viewer's link is for: { presentationId, signedInOnly }, or null once it has ended. */
    watched: byToken,
    isOpen: (presentationId) => talk?.presentationId === presentationId,
    isHeldBy: (userId) => talk?.userId === userId,
    prepareNext, stopJob, forget, progressOf,
    /** The server is stopping. The talk isn't marked as ended, so it can carry on after a restart. */
    close() {
      stopping = true;
      clearInterval(pinging);
      clearTimeout(talk?.timer);
      for (const ws of everySocket()) ws.close(1001);
    },
  };
}
