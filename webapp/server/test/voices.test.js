import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { after, before, beforeEach, test } from 'node:test';
import WebSocket from 'ws';
import { presenterKey } from '../src/talks.js';
import { FRIEND, browser, signIn, startServer, wav, writeDeck } from './helpers.js';

let server; let owner; let friend; let deckId; let laptop;
const sockets = [];
before(async () => {
  server = await startServer({ createServer, graceMs: 50 });
  await writeDeck(server.preparedDir, 'deck');
  await server.library.refresh(server.ownerId, { force: true });
  owner = await signIn(server);
  friend = await signIn(server, FRIEND);
  [{ id: deckId }] = await (await owner.get('/api/presentations')).json();
});
beforeEach(async () => {
  laptop?.socket.close();
  await server.db.query('DELETE FROM voices');
  laptop = await connectLaptop();
});
after(async () => { sockets.forEach((s) => s.terminate()); await server.close(); });

const address = () => server.origin.replace('http://localhost', 'ws://127.0.0.1');
async function connect(url, headers) {
  const socket = new WebSocket(address() + url, { headers });
  sockets.push(socket);
  const queue = []; const waiting = [];
  socket.on('message', (data) => { const m = JSON.parse(data); if (waiting.length) waiting.shift()(m); else queue.push(m); });
  await once(socket, 'open');
  return {
    socket, send: (m) => socket.send(JSON.stringify(m)),
    next: () => (queue.length ? queue.shift() : new Promise((resolve, reject) => { waiting.push(resolve); setTimeout(() => reject(new Error('Nothing arrived')), 2000).unref(); })),
    get waiting() { return queue.length; },
  };
}
async function connectLaptop(hello = { voices: true }) {
  const l = await connect('/api/presenter', { authorization: `Bearer ${presenterKey(server.config)}` });
  l.send({ link: 'hello', dir: null, ...hello });
  return l;
}
const openTalk = () => connect(`/api/presentations/${deckId}/talk`, { origin: server.origin, cookie: [...owner.jar].map(([k, v]) => `${k}=${v}`).join('; ') });

const state = async (b = owner) => (await b.get('/api/voice')).json();
async function eventually(check) {
  for (let i = 0; ; i += 1) {
    try { return await check(); } catch (err) { if (i > 60) throw err; }
    await new Promise((resolve) => { setTimeout(resolve, 25); });
  }
}
/** The helper browser only sends JSON, so sound goes by itself. */
const record = async (b, seconds = 10, token) => {
  token ??= (await (await b.get('/api/voice/passage')).json()).token;
  return fetch(new URL(`/api/voice/recording?passage=${token}`, server.origin.replace('localhost', '127.0.0.1')), {
    method: 'POST', body: Buffer.alloc(seconds * 48_000, 1),
    headers: { origin: server.origin, 'content-type': 'application/octet-stream', cookie: [...b.jar].map(([k, v]) => `${k}=${v}`).join('; ') },
  });
};
const sound = (text) => Buffer.from(`fLaC ${text}`);
function answer(job, { say = (n) => `slide ${n}` } = {}) {
  for (const { n, sentences } of job.items) {
    const data = sound(say(n));
    laptop.send({ link: 'spoken', job: job.job, last: false, data: data.subarray(0, 5).toString('base64') });
    laptop.send({ link: 'spoken', job: job.job, last: true, data: data.subarray(5).toString('base64'), n, seconds: 7, captions: sentences.map((s, i) => [i, s]), peaks: [1, 0.5] });
  }
  laptop.send({ link: 'spoke', job: job.job });
}
async function makeVoice(b = owner) {
  assert.equal((await record(b)).status, 200);
  answer(await laptop.next());
  await eventually(async () => assert.equal((await state(b)).draft.status, 'review'));
  assert.equal((await b.post('/api/voice/accept')).status, 200);
}

test('a recording becomes a sample, and only counts once its owner accepts it', async () => {
  assert.equal((await record(owner, 3)).status, 400);
  assert.equal((await record(owner, 10, 'made.up')).status, 400);
  const theirs = (await (await friend.get('/api/voice/passage')).json()).token;
  assert.equal((await record(owner, 10, theirs)).status, 400);
  assert.equal((await record(browser(server.origin), 10, theirs)).status, 401);

  assert.equal((await record(owner)).status, 200);
  const job = await laptop.next();
  assert.equal(job.link, 'speak');
  assert.equal(Buffer.from(job.recording, 'base64').toString('latin1', 0, 4), 'RIFF');
  assert.ok(job.check.words.every((w) => job.check.text.includes(w)));
  assert.equal((await state()).draft.status, 'making');
  answer(job);
  const { draft, voice } = await eventually(async () => { const s = await state(); assert.equal(s.draft.status, 'review'); return s; });
  assert.equal(voice, null);
  assert.equal(await (await owner.get(`/api/voice/samples/${draft.id}`)).text(), 'fLaC slide 0');
  assert.equal((await friend.get(`/api/voice/samples/${draft.id}`)).status, 404);
  assert.equal((await state(friend)).draft, null);
  await owner.post('/api/voice/accept');
  assert.equal((await state()).voice.id, draft.id);
  assert.equal((await state()).decks[0].own, false); // a deck changes only when asked
});

test('a problem with the recording is shown', async () => {
  await record(owner);
  laptop.send({ link: 'not_spoken', job: (await laptop.next()).job, text: 'Too quiet.' });
  await eventually(async () => assert.equal((await state()).draft.note, 'Too quiet.'));
  assert.equal((await owner.go('/api/voice/draft', { method: 'DELETE' })).status, 200);
  assert.equal((await state()).draft, null);
});

test('a deck is narrated again in the new voice, answers in it, and goes back', async () => {
  assert.equal((await owner.post(`/api/presentations/${deckId}/voice`)).status, 409);
  await makeVoice();
  await makeVoice(friend);
  assert.equal((await friend.post(`/api/presentations/${deckId}/voice`)).status, 404);
  assert.equal((await owner.post(`/api/presentations/${deckId}/voice`)).status, 200);
  const job = await laptop.next();
  assert.deepEqual(job.items, [{ n: 1, sentences: ['Words 1'] }, { n: 2, sentences: ['Words 2'] }]);
  assert.equal(job.check, undefined);
  const audio = `/api/presentations/${deckId}/slides/1/audio`;
  assert.deepEqual(Buffer.from(await (await owner.get(audio)).arrayBuffer()), wav()); // until it is finished
  answer(job);
  await eventually(async () => assert.equal((await state()).decks[0].own, true));

  const whole = await owner.get(audio);
  assert.equal(await whole.text(), 'fLaC slide 1');
  assert.equal((await owner.get(audio, { 'if-none-match': whole.headers.get('etag'), 'cache-control': 'max-age=0' })).status, 304);
  const part = await owner.get(audio, { range: 'bytes=5-9' });
  assert.deepEqual([part.status, part.headers.get('content-range'), await part.text()], [206, 'bytes 5-9/12', 'slide']);
  assert.equal(await (await owner.get(audio, { range: 'bytes=5-' })).text(), 'slide 1');
  assert.equal((await owner.get(audio, { range: 'bytes=50-' })).status, 416);
  assert.equal((await (await owner.get(`/api/presentations/${deckId}`)).json()).seconds, 14);

  const talk = await openTalk();
  const opened = await laptop.next();
  assert.equal(opened.link, 'open');
  assert.equal(opened.voice.id, (await state()).voice.id);
  assert.equal((await owner.go(`/api/presentations/${deckId}/voice`, { method: 'DELETE' })).status, 409);
  assert.equal((await owner.go('/api/voice', { method: 'DELETE' })).status, 409);
  talk.send({ type: 'end' });
  assert.deepEqual(await laptop.next(), { link: 'close' });

  await owner.go(`/api/presentations/${deckId}/voice`, { method: 'DELETE' });
  assert.deepEqual(Buffer.from(await (await owner.get(audio)).arrayBuffer()), wav());
  await owner.post(`/api/presentations/${deckId}/voice`); // recorded before, so at once
  assert.equal((await state()).decks[0].own, true);
  await owner.go('/api/voice', { method: 'DELETE' });
  assert.deepEqual(Buffer.from(await (await owner.get(audio)).arrayBuffer()), wav());
  const left = await server.db.query('SELECT 1 FROM narrations');
  assert.equal(left.rowCount, 0);
});

test('a new voice leaves decks in the earlier one until they are recorded again', async () => {
  await makeVoice();
  await owner.post(`/api/presentations/${deckId}/voice`);
  answer(await laptop.next());
  await eventually(async () => assert.equal((await state()).decks[0].own, true));
  await makeVoice();
  assert.equal((await state()).decks[0].earlier, true);
  assert.equal((await owner.get(`/api/presentations/${deckId}/slides/1/audio`)).headers.get('content-type'), 'audio/flac');
  await owner.post(`/api/presentations/${deckId}/voice`);
  answer(await laptop.next(), { say: () => 'newer' });
  await eventually(async () => assert.equal((await state()).decks[0].earlier, false));
  assert.equal((await server.db.query('SELECT 1 FROM voices')).rowCount, 1);
});

test('a talk goes first, and only what is missing is recorded afterwards', async () => {
  await makeVoice();
  await owner.post(`/api/presentations/${deckId}/voice`);
  const job = await laptop.next();
  answer({ ...job, items: job.items.slice(0, 1), job: job.job });
  const rest = await laptop.next(); // it said it was finished, but a slide is missing
  assert.deepEqual(rest.items.map((i) => i.n), [2]);
  const talk = await openTalk();
  assert.deepEqual(await laptop.next(), { link: 'open', dir: 'prepared/deck' });
  answer(rest); // too late
  await new Promise((resolve) => { setTimeout(resolve, 150); });
  assert.equal(laptop.waiting, 0);
  assert.equal((await state()).laptop, 'talk');
  talk.send({ type: 'end' });
  assert.deepEqual(await laptop.next(), { link: 'close' });
  const again = await laptop.next();
  assert.deepEqual(again.items.map((i) => i.n), [2]);
  await owner.go(`/api/presentations/${deckId}/voice`, { method: 'DELETE' });
  assert.deepEqual(await laptop.next(), { link: 'quiet', job: again.job });
  assert.equal((await state()).decks[0].recording, null);
});

test('a slide with a new script is recorded again', async () => {
  await makeVoice();
  await owner.post(`/api/presentations/${deckId}/voice`);
  answer(await laptop.next());
  await eventually(async () => assert.equal((await state()).decks[0].own, true));
  await writeFile(path.join(server.preparedDir, 'deck/audio/narration.json'), JSON.stringify({ 1: { seconds: 1, captions: [[0, 'Words 1']] }, 2: { seconds: 2, captions: [[0, 'Other words']] } }));
  await server.library.refresh(server.ownerId, { force: true });
  const job = await laptop.next();
  assert.deepEqual(job.items, [{ n: 2, sentences: ['Other words'] }]);
  answer(job);
  await eventually(async () => assert.equal((await state()).decks[0].own, true));
});

test('an older presenter on the laptop is not asked to make voices', async () => {
  laptop.socket.close();
  laptop = await connectLaptop({});
  await eventually(async () => assert.equal((await state()).laptop, 'old'));
  await record(owner);
  await new Promise((resolve) => { setTimeout(resolve, 120); });
  assert.equal(laptop.waiting, 0);
});
