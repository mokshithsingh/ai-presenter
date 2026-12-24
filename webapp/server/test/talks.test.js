import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { after, before, test } from 'node:test';
import WebSocket from 'ws';
import { createTalks, presenterKey } from '../src/talks.js';
import { FRIEND, browser, signIn, startServer, writeDeck } from './helpers.js';

let server; let owner; let friend; let deckId; let otherId;
const open = [];

before(async () => {
  server = await startServer({ createServer, graceMs: 200, room: { offerMs: 150, listenMs: 400, awayMs: 100 } });
  await writeDeck(server.preparedDir, 'deck');
  await writeDeck(server.preparedDir, 'other');
  await writeDeck(server.preparedDir, 'half', { slides: 2, narrated: 1 });
  await server.library.refresh(server.ownerId, { force: true });
  owner = await signIn(server);
  friend = await signIn(server, FRIEND);
  const { presentations } = await (await owner.get('/api/home')).json();
  const idOf = (name) => presentations.find((p) => p.name === name).id;
  deckId = idOf('Deck');
  otherId = idOf('Other');
});
after(async () => { open.forEach((c) => c.socket.terminate()); await server.close(); });

/** A websocket whose messages can be waited for one at a time. */
function connect(path, headers) {
  const socket = new WebSocket(server.origin.replace('http://localhost', 'ws://127.0.0.1') + path, { headers });
  const queue = []; const waiting = [];
  const give = (item) => (waiting.length ? waiting.shift()(item) : queue.push(item));
  socket.on('message', (data, isBinary) => give(isBinary ? data : JSON.parse(data)));
  socket.on('close', (_, reason) => give({ closed: String(reason) }));
  const client = {
    socket,
    next: (late = new Error('Nothing arrived')) => (queue.length ? Promise.resolve(queue.shift()) : new Promise((resolve, reject) => {
      const take = (item) => { clearTimeout(timer); resolve(item); };
      const timer = setTimeout(() => { waiting.splice(waiting.indexOf(take), 1); reject(late); }, 2000);
      waiting.push(take);
    })),
    send: (m) => socket.send(Buffer.isBuffer(m) ? m : JSON.stringify(m)),
  };
  // The messages these tests are not about: who is here, and what everybody sees.
  client.news = async (skip = ['link', 'history', 'people', 'view', 'room', 'joined']) => {
    let item;
    do item = await client.next(); while (skip.includes(item.type));
    return item;
  };
  client.until = async (type, fits = () => true) => {
    let item;
    do item = await client.next(); while (item.type !== type || !fits(item));
    return item;
  };
  open.push(client);
  return new Promise((resolve, reject) => {
    socket.on('open', () => resolve(client));
    socket.on('unexpected-response', (_, res) => { res.resume(); reject(new Error(String(res.statusCode))); });
    socket.on('error', reject);
  });
}
const cookies = (b) => [...b.jar].map(([k, v]) => `${k}=${v}`).join('; ');
const joinTalk = (b, id = deckId, origin = server.origin) => connect(`/api/presentations/${id}/talk`, { origin, cookie: b ? cookies(b) : '' });
const joinPresenter = (key = presenterKey(server.config)) => connect('/api/presenter', { authorization: `Bearer ${key}` });

test('live connections are refused without the right key, sign-in, page or deck', async () => {
  await assert.rejects(joinPresenter('wrong'), /401/);
  await assert.rejects(connect('/api/presenter', {}), /401/);
  await assert.rejects(joinTalk(null), /401/);
  await assert.rejects(joinTalk(owner, deckId, 'https://evil.example'), /403/);
  await assert.rejects(joinTalk(friend), /404/);
  const { presentations } = await (await owner.get('/api/home')).json();
  await assert.rejects(joinTalk(owner, presentations.find((p) => p.name === 'Half').id), /404/);
  await assert.rejects(connect('/api/elsewhere', {}), /404/);
});

test('a talk opens the deck, passes questions both ways, saves them and closes the deck', async () => {
  const page = await joinTalk(owner);
  assert.deepEqual(await page.news(), { type: 'presenter', state: 'offline' });
  page.send({ type: 'ask_text', slide: 1, qid: 1, text: 'too early' });

  const presenter = await joinPresenter();
  presenter.send({ link: 'hello', dir: null });
  assert.deepEqual(await page.news(), { type: 'presenter', state: 'loading' });
  assert.deepEqual(await presenter.next(), { link: 'open', dir: 'prepared/deck' });
  presenter.send({ link: 'opened', dir: 'prepared/other' }); // late news about another deck
  presenter.send({ link: 'opened', dir: 'prepared/deck' });
  assert.deepEqual(await page.news(), { type: 'presenter', state: 'ready' });

  page.send({ type: 'started' });
  page.send({ type: 'ptt_start', slide: 1 });
  page.send(Buffer.alloc(8, 1));
  page.send({ type: 'ptt_end', slide: 1, qid: 7 });
  page.send({ type: 'ask_text', slide: 2, qid: 8, text: '  next?  ' });
  page.send({ type: 'something else', slide: 1, qid: 9 });
  assert.deepEqual(await presenter.next(), { relay: { type: 'ptt_start', slide: 1 } });
  assert.deepEqual(await presenter.next(), Buffer.alloc(8, 1));
  assert.deepEqual(await presenter.next(), { relay: { type: 'ptt_end', slide: 1, qid: 7 } });
  assert.deepEqual(await presenter.next(), { relay: { type: 'ask_text', slide: 2, qid: 8, text: 'next?' } });

  const turn = { type: 'turn', question: 'What is it?', answer: 'A thing.', opener: 'Let me see.', action: 'go_to_slide', slide: 2, from: 1, note: '', timings: { opener_s: 0.5, first_speech_s: 1.5 } };
  presenter.send({ relay: { type: 'slide', n: 2 } });
  presenter.send(Buffer.alloc(6, 2));
  presenter.send({ relay: turn });
  presenter.send({ relay: { type: 'status', text: "Didn't hear anything." } });
  assert.deepEqual(await page.news(), { type: 'slide', n: 2, qid: 7 });
  assert.deepEqual(await page.news(), Buffer.alloc(6, 2));
  const { at, ...logged } = await page.news();
  assert.ok(Date.parse(at));
  assert.deepEqual(logged, { ...turn, qid: 7, asker: null });
  assert.equal((await page.news()).qid, 8);
  await new Promise((resolve) => { setTimeout(resolve, 100); }); // saving isn't waited for
  await joinTalk(owner).then(async (again) => {
    const { turns } = await again.until('history');
    assert.deepEqual(turns.map((t) => [t.question, t.asker]), [['What is it?', null]]);
    assert.equal((await page.news()).type, 'taken');
    again.send({ type: 'end' });
    let last;
    do last = await again.next(); while (!last.closed);
    assert.equal(last.closed, 'ended');
  });

  assert.deepEqual(await presenter.next(), { link: 'close' });
  const { lastTalk } = await (await owner.get('/api/home')).json();
  assert.equal(lastTalk.name, 'Deck');
  assert.equal(lastTalk.questions, 1);
  assert.equal(lastTalk.moved, 1);
  assert.equal(lastTalk.firstSeconds, 0.5);
  assert.equal(lastTalk.asked[0].question, 'What is it?');
  assert.equal((await (await friend.get('/api/home')).json()).lastTalk, null);
  const { rows } = await server.db.query('SELECT ended_at FROM talks');
  assert.equal(rows.length, 1);
  assert.ok(rows[0].ended_at);
  presenter.socket.terminate();
});

test('a talk survives a reload, moves between tabs and decks, and closes after the page is gone', async () => {
  const presenter = await joinPresenter();
  presenter.send({ link: 'hello', dir: 'prepared/deck' }); // left open from before
  assert.deepEqual(await presenter.next(), { link: 'close' });

  const first = await joinTalk(owner);
  assert.equal((await first.news()).state, 'loading');
  assert.equal((await presenter.next()).link, 'open');
  presenter.send({ link: 'opened', dir: 'prepared/deck' });
  assert.equal((await first.news()).state, 'ready');

  const second = await joinTalk(owner);
  assert.equal((await second.news()).state, 'ready');
  assert.equal((await first.news()).type, 'taken');
  assert.deepEqual(await first.news(), { closed: 'taken' });

  const third = await joinTalk(owner, otherId);
  assert.deepEqual(await second.news(), { closed: 'ended' });
  assert.deepEqual(await presenter.next(), { link: 'close' });
  assert.deepEqual(await presenter.next(), { link: 'open', dir: 'prepared/other' });
  assert.equal((await third.news()).state, 'loading');
  presenter.send({ link: 'failed', dir: 'prepared/other', text: 'No room.' });
  assert.deepEqual(await third.news(), { type: 'presenter', state: 'failed', text: 'No room.' });
  third.send({ type: 'retry' });
  assert.equal((await third.news()).state, 'loading');
  assert.equal((await presenter.next()).link, 'open');

  third.socket.close();
  assert.deepEqual(await presenter.next(), { link: 'close' }); // after the grace time
  presenter.socket.terminate();
});

// ---- Viewers ----

const watchTalk = async (token, { name, as, key } = {}) => {
  const viewer = await connect(`/api/watch/${token}/live`, { origin: server.origin, cookie: as ? cookies(as) : '' });
  viewer.send({ type: 'join', name, key });
  return viewer;
};
const closing = async (client) => {
  let item;
  do item = await client.next(); while (item.closed === undefined);
  return item.closed;
};
const show = (page, phase, more = {}) => page.send({ type: 'view', view: { phase, slide: 1, time: 0, qid: 0, playing: 0, ...more } });

async function liveTalk() {
  const presenter = await joinPresenter();
  presenter.send({ link: 'hello', dir: null });
  const page = await joinTalk(owner);
  const { token } = await page.until('link');
  await presenter.next();
  presenter.send({ link: 'opened', dir: 'prepared/deck' });
  await page.until('presenter', (m) => m.state === 'ready');
  page.send({ type: 'started' });
  show(page, 'presenting');
  return {
    presenter, page, token,
    async end() {
      page.send({ type: 'end' });
      await closing(page);
      presenter.socket.terminate();
    },
  };
}
test('a flood of connections or messages is stopped', async () => {
  const { page, token, end } = await liveTalk();
  const ana = await watchTalk(token, { name: 'Ana' });
  await ana.until('room');
  for (let i = 0; i < 50; i += 1) ana.send({ type: 'leave_line' });
  let told = 0;
  while (await ana.next(null).catch(() => null)) told += 1;
  assert.ok(told >= 29 && told <= 32, `told ${told} times`);

  const { config, db, accounts, library } = server;
  const strict = createTalks({ config: { ...config, trustProxy: 1 }, db, accounts, library, maxTries: 1 });
  const other = createServer().listen(0, '127.0.0.1');
  strict.attach(other);
  await once(other, 'listening');
  const from = (forwarded) => new Promise((resolve) => {
    new WebSocket(`ws://127.0.0.1:${other.address().port}/api/presenter`, { headers: { 'x-forwarded-for': forwarded } })
      .on('unexpected-response', (_, res) => { res.resume(); resolve(res.statusCode); }).on('error', () => {});
  });
  assert.equal(await from('1.1.1.1, 9.9.9.9'), 401);
  assert.equal(await from('2.2.2.2, 9.9.9.9'), 429); // only the address that the proxy added counts
  assert.equal(await from('3.3.3.3'), 401);
  strict.close();
  other.close();
  ana.send(Buffer.alloc(200 * 1024)); // larger than any piece of speech
  assert.equal(await closing(ana), '');
  await page.until('people', (m) => !m.viewers.length);
  await end();
});

const idle = (room) => room.ready && room.hosted;

test('viewers follow the talk by link, and the link stops with the talk', async () => {
  const { page, presenter, token, end } = await liveTalk();
  const guest = browser(server.origin);
  const deck = await (await guest.get(`/api/watch/${token}`)).json();
  assert.deepEqual([deck.name, deck.slides.length, deck.signedInOnly, deck.me], ['Deck', 2, false, null]);
  assert.equal((await guest.get(`/api/watch/${token}/slides/2/image`)).status, 200);
  assert.equal((await guest.get(`/api/watch/${token}/slides/3/image`)).status, 404);
  assert.equal((await guest.get(`/api/watch/${'x'.repeat(43)}`)).status, 404);
  assert.equal((await guest.get('/api/presentations')).status, 401);
  assert.equal((await guest.post(`/api/watch/${token}/code`, { email: 'any@example.com' })).status, 404);
  await assert.rejects(connect(`/api/watch/${token}/live`, { origin: 'https://evil.example' }), /403/);

  const nobody = await watchTalk(token, { name: '  ' });
  assert.equal(await closing(nobody), 'name');
  const ana = await watchTalk(token, { name: ` Ana\u0000\n  ${'a'.repeat(60)}` });
  assert.equal((await ana.until('view')).phase, 'presenting');
  const { viewers } = await page.until('people', (m) => m.viewers.length);
  assert.equal(viewers[0].name, `Ana ${'a'.repeat(36)}`);
  assert.equal(viewers[0].email, null);

  presenter.send({ relay: { type: 'say', qid: 5, text: 'Hello.' } });
  presenter.send(Buffer.alloc(6, 3));
  assert.equal((await ana.until('say')).text, 'Hello.');
  assert.deepEqual(await ana.next(), Buffer.alloc(6, 3));
  show(page, 'presenting', { slide: 2, time: 4 });
  assert.equal((await ana.until('view')).slide, 2);
  // Viewers can't steer the talk.
  ana.send({ type: 'view', view: { phase: 'done', slide: 1 } });
  ana.send({ type: 'end' });
  ana.send({ type: 'release' });
  await end();
  assert.equal(await closing(ana), 'ended');
  assert.equal((await guest.get(`/api/watch/${token}`)).status, 404);
  await assert.rejects(watchTalk(token, { name: 'Late' }), /404/);
});

test('one viewer asks at a time, the others wait in line, and the log says who asked', async () => {
  const { page, presenter, token, end } = await liveTalk();
  const ana = await watchTalk(token, { name: 'Ana' });
  await ana.until('room', idle);
  const bo = await watchTalk(token, { as: friend, name: 'ignored if the account has one' });
  await bo.until('room', idle);

  ana.send({ type: 'ask_start' });
  ana.send(Buffer.alloc(8, 1));
  bo.send(Buffer.alloc(8, 9)); // not Bo's turn, so nobody hears it
  bo.send({ type: 'ask_text', text: 'Bo asks' });
  let guest = await page.until('guest');
  assert.deepEqual([guest.stage, guest.asker.name, guest.asker.email], ['listening', 'Ana', null]);
  show(page, 'listening');
  assert.equal((await bo.until('room', (m) => m.place)).asking.name, 'Ana');
  assert.equal((await bo.until('room')).asking?.email, undefined);
  ana.send({ type: 'ask_end' });
  guest = await page.until('guest');
  assert.equal(guest.stage, 'thinking');
  const first = guest.qid;
  assert.deepEqual(await presenter.next(), { relay: { type: 'ptt_start', slide: 1 } });
  assert.deepEqual(await presenter.next(), Buffer.alloc(8, 1));
  assert.deepEqual(await presenter.next(), { relay: { type: 'ptt_end', slide: 1, qid: first } });
  show(page, 'thinking', { qid: first, playing: first });

  const turn = { type: 'turn', answer: 'So.', slide: 1, from: 1, timings: {} };
  presenter.send({ relay: { ...turn, question: 'Ana asks' } });
  let logged = await page.until('turn');
  assert.deepEqual([logged.qid, logged.asker], [first, { name: 'Ana', email: null }]);
  show(page, 'questions', { qid: first });

  guest = await page.until('guest'); // Bo's turn comes by itself
  assert.deepEqual([guest.stage, guest.text, guest.asker.email], ['thinking', 'Bo asks', FRIEND]);
  assert.equal((await presenter.next()).relay.text, 'Bo asks');
  show(page, 'questions', { qid: first }); // sent before the page heard about Bo: it must not free the floor
  ana.send({ type: 'ask_start' });
  await ana.until('room', (m) => m.place === 1);
  presenter.send({ relay: { ...turn, question: 'Bo asks' } });
  logged = await page.until('turn');
  assert.equal(logged.asker.email, FRIEND);
  show(page, 'thinking', { qid: guest.qid });
  show(page, 'questions', { qid: guest.qid });
  await ana.until('room', (m) => m.asking?.stage === 'offered' && m.asking.name === 'Ana');
  assert.match((await ana.until('notice')).text, /passed/); // Ana didn't use the turn

  // The presenter can always take over, and a viewer who holds on too long is sent as is.
  ana.send({ type: 'ask_start' });
  await page.until('guest', (m) => m.stage === 'listening');
  page.send({ type: 'ptt_start', slide: 1 });
  assert.match((await ana.until('notice')).text, /taken over/);
  show(page, 'listening');
  show(page, 'questions');
  ana.send({ type: 'ask_start' });
  await page.until('guest', (m) => m.stage === 'listening');
  await page.until('guest', (m) => m.stage === 'thinking');
  await end();

  const { rows } = await server.db.query('SELECT question, asker_name, asker_email FROM questions WHERE asker_name IS NOT NULL ORDER BY id');
  assert.deepEqual(rows.map((r) => [r.question, r.asker_name, r.asker_email])[0], ['Ana asks', 'Ana', null]);
  assert.equal(rows[1].asker_email, FRIEND);
});

test('a viewer who leaves while speaking gives the floor back', async () => {
  const { page, token, end } = await liveTalk();
  const ana = await watchTalk(token, { name: 'Ana' });
  const bo = await watchTalk(token, { name: 'Bo' });
  await bo.until('room', idle);
  ana.send({ type: 'ask_start' });
  await page.until('guest');
  bo.send({ type: 'ask_start' });
  await bo.until('room', (m) => m.place === 1);
  ana.socket.terminate();
  assert.equal((await page.until('guest')).stage, 'cancelled');
  await bo.until('room', (m) => m.asking?.name === 'Bo');
  await end();
});

test('with signed-in viewers only, a proven address watches this talk and nothing else', async () => {
  const { page, token, end } = await liveTalk();
  const ana = await watchTalk(token, { name: 'Ana' });
  const bo = await watchTalk(token, { as: friend, name: 'Bo' });
  await page.until('people', (m) => m.viewers.length === 2);
  page.send({ type: 'signed_in_only', value: true });
  assert.equal(await closing(ana), 'signin');
  assert.equal((await page.until('link')).signedInOnly, true);
  assert.equal((await page.until('people', (m) => m.viewers.length === 1)).viewers[0].name, 'Bo');
  assert.equal(await closing(await watchTalk(token, { name: 'Ana' })), 'signin');

  const guest = browser(server.origin);
  const before = await (await guest.get(`/api/watch/${token}`)).json();
  assert.deepEqual([before.slides, before.me], [null, null]);
  assert.equal((await guest.get(`/api/watch/${token}/slides/1/image`)).status, 401);

  const email = 'viewer@example.com'; // not on the invite list
  assert.equal((await guest.post(`/api/watch/${token}/code`, { email, name: 'Vi' })).status, 200);
  const { code } = server.sent.at(-1);
  assert.equal(server.sent.at(-1).email, email);
  guest.jar.set('lectern_code', guest.jar.get('lectern_watch_code'));
  assert.equal((await guest.post('/api/auth/verify', { code })).status, 400); // it can't make an account session
  assert.equal((await guest.post(`/api/watch/${token}/verify`, { code })).status, 200);
  const after_ = await (await guest.get(`/api/watch/${token}`)).json();
  assert.deepEqual([after_.slides.length, after_.me], [2, { name: 'Vi', email }]);
  assert.equal((await guest.get(`/api/watch/${token}/slides/1/image`)).status, 200);
  for (const path of ['/api/me', '/api/home', '/api/presentations', `/api/presentations/${deckId}`]) {
    assert.equal((await guest.get(path)).status, 401, path);
  }
  await assert.rejects(joinTalk(guest), /401/);
  assert.equal((await server.db.query('SELECT 1 FROM users WHERE email = $1', [email])).rowCount, 0);

  await watchTalk(token, { as: guest, name: 'Somebody else' });
  const { viewers } = await page.until('people', (m) => m.viewers.length === 2);
  assert.deepEqual([viewers[1].name, viewers[1].email], ['Vi', email]);
  await guest.post('/api/watch/signout');
  assert.equal((await guest.get(`/api/watch/${token}/slides/1/image`)).status, 401);
  bo.socket.terminate();
  await end();
});

test('the presenter sees who joined and who left, and a reload is not a new person', async () => {
  const { page, token, end } = await liveTalk();
  const who = (m) => m.members.map((x) => [x.name, x.email, Boolean(x.leftAt)]);
  const key = 'a-key-of-ana-only-1';
  const ana = await watchTalk(token, { name: 'Ana', key });
  const other = await watchTalk(token, { name: 'Ana' }); // somebody else who typed the same name
  const bo = await watchTalk(token, { as: friend, name: 'Bo' });
  const all = await page.until('people', (m) => m.members.length === 3);
  assert.deepEqual(who(all), [['Ana', null, false], ['Ana', null, false], ['Bo', FRIEND, false]]);
  assert.ok(!JSON.stringify(all).includes(key));

  ana.socket.close();
  await page.until('people', (m) => m.viewers.length === 2);
  const again = await watchTalk(token, { name: 'Ana', key });
  assert.deepEqual(who(await page.until('people', (m) => m.viewers.length === 3)), who(all));
  const second = await watchTalk(token, { as: friend, name: 'Bo' }); // the same account on another device
  bo.socket.close();
  await new Promise((resolve) => setTimeout(resolve, 200));
  other.socket.close();
  assert.deepEqual(who(await page.until('people', (m) => m.members.some((x) => x.leftAt))),
    [['Ana', null, false], ['Ana', null, true], ['Bo', FRIEND, false]]);

  // Viewers are told how many are watching, and nobody's address or whether they left.
  assert.deepEqual(Object.keys(await again.until('room')).sort(), ['asking', 'hosted', 'place', 'ready', 'type', 'watching']);
  second.socket.close(); again.socket.close();
  await end();
});
