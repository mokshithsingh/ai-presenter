import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile, readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { cleanName } from '../src/files.js';
import { presenterKey } from '../src/talks.js';
import { FRIEND, connector, signIn, startServer, writeDeck } from './helpers.js';

let server; let owner; let friend; let connect; let closeAll; let laptop;
const PDF = '%PDF-1.7 slides';
before(async () => {
  server = await startServer({ createServer });
  ({ connect, closeAll } = connector(server));
  owner = await signIn(server);
  friend = await signIn(server, FRIEND);
});
after(async () => { closeAll(); await server.close(); });

const at = (...parts) => path.join(server.projectDir, ...parts);
const json = async (res) => (await res).json();
const deckOf = (id, who = owner) => json(who.get(`/api/presentations/${id}`));
const dirOf = async (id) => (await server.db.query('SELECT dir FROM presentations WHERE id = $1', [id])).rows[0]?.dir;
const queueOf = (id) => owner.post(`/api/presentations/${id}/prepare`);
async function until(check) {
  for (let i = 0; i < 100; i += 1) {
    const value = await check();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error('It never happened');
}
const put = (who, url, content) => who.put(`${url}&at=0&size=${Buffer.byteLength(content)}`, content);
async function upload(name, documents = ['notes.pdf']) {
  const { id } = await json(owner.post('/api/presentations', { name }));
  assert.equal((await put(owner, `/api/presentations/${id}/deck?name=slides.pdf`, PDF)).status, 201);
  for (const d of documents) assert.equal((await put(owner, `/api/presentations/${id}/documents?name=${encodeURIComponent(d)}`, '%PDF words')).status, 201);
  return id;
}
async function connectLaptop(hello = {}) {
  laptop = await connect('/api/presenter', { authorization: `Bearer ${presenterKey(server.config)}` });
  laptop.send({ link: 'hello', dir: null, job: null, prepares: true, ...hello });
  assert.equal((await laptop.next()).link, 'keep');
}

test('file names are made safe', () => {
  assert.equal(cleanName('../../etc/passwd.pdf'), 'passwd.pdf');
  assert.equal(cleanName('C:\\Users\\me\\Q3 talk.pptx'), 'Q3 talk.pptx');
  assert.equal(cleanName('..hidden\n.pdf'), 'hidden.pdf');
  assert.equal(cleanName('.pdf'), 'pdf'); // no type, so it is refused
  assert.equal(cleanName('..'), '');
  const long = cleanName(`${'ü'.repeat(300)}.pdf`);
  assert.ok(Buffer.byteLength(long) <= 150 && long.endsWith('ü.pdf'));
});

test('an upload gets a folder of its own, by person and presentation', async () => {
  const id = await upload('My talk', ['notes.pdf', 'notes.pdf']);
  const { id: ownerId } = (await server.db.query('SELECT id FROM users WHERE email = $1', [server.config.ownerEmail])).rows[0];
  const dir = await dirOf(id);
  assert.equal(dir, `data/users/${ownerId}/${id}`);
  assert.deepEqual(await readdir(at(dir, 'sources/deck')), ['slides.pdf']);
  assert.deepEqual((await readdir(at(dir, 'sources/documents'))).sort(), ['notes (2).pdf', 'notes.pdf']);
  assert.equal((await stat(at(dir))).mode & 0o777, 0o700);
  assert.deepEqual(await json(owner.get('/api/presentations')), []); // not listed before it is complete

  assert.equal((await queueOf(id)).status, 200);
  const deck = await deckOf(id);
  assert.equal(deck.status, 'preparing');
  assert.deepEqual(deck.progress, { waitingFor: 'laptop' });
  assert.equal((await owner.del(`/api/presentations/${id}`)).status, 200);
  await assert.rejects(stat(at(dir)), /ENOENT/);
  assert.equal((await owner.get(`/api/presentations/${id}`)).status, 404);
});

test('wrong files are refused and leave nothing behind', async () => {
  const { id } = await json(owner.post('/api/presentations', { name: 'Wrong' }));
  const tryPut = async (what, content) => (await put(owner, `/api/presentations/${id}/${what}`, content)).status;
  assert.equal((await owner.post('/api/presentations', { name: ' ' })).status, 400);
  assert.equal(await tryPut('deck?name=run.exe', 'MZ'), 415);
  assert.equal(await tryPut('deck?name=slides.pdf', 'not a pdf'), 415);
  assert.equal(await tryPut('deck?name=slides.pptx', PDF), 415);
  assert.equal(await tryPut('deck?', PDF), 415);
  assert.equal(await tryPut('documents?name=empty.txt', ''), 400);
  assert.equal(await tryPut('elsewhere?name=a.pdf', PDF), 404);
  assert.equal((await queueOf(id)).status, 400); // no slides yet
  assert.deepEqual((await readdir(at(await dirOf(id)), { recursive: true })).sort(), ['sources', 'sources/deck', 'sources/documents']);
  await owner.del(`/api/presentations/${id}`);
});

test('nobody else can change a presentation or add to it', async () => {
  const id = await upload('Private');
  const doc = (await server.db.query('SELECT id FROM documents WHERE presentation_id = $1', [id])).rows[0].id;
  const url = `/api/presentations/${id}`;
  for (const res of [
    put(friend, `${url}/deck?name=a.pdf`, PDF), put(friend, `${url}/documents?name=a.pdf`, PDF), friend.post(`${url}/prepare`),
    friend.del(url), friend.del(`${url}/documents/${doc}`), friend.get(`${url}/documents/${doc}`),
  ]) assert.equal((await res).status, 404);
  assert.equal((await owner.go(url, { method: 'DELETE', headers: { origin: 'https://evil.example' } })).status, 403);
  await owner.del(url);
});

test('the laptop prepares uploads one at a time, and a talk goes first', async () => {
  const [first, second] = [await upload('First', ['notes.pdf', 'scan.pdf']), await upload('Second', [])];
  await queueOf(first); await queueOf(second);
  const [a, b] = [await dirOf(first), await dirOf(second)];
  await connectLaptop();
  assert.deepEqual(await laptop.next(), { link: 'prepare', dir: a, title: 'First' });
  laptop.send({ link: 'progress', dir: a, step: 'scripts', part: 0.5 });
  await until(async () => (await deckOf(first)).progress.step === 'scripts');
  assert.deepEqual((await deckOf(first)).progress, { step: 'scripts', part: 0.5 });
  assert.deepEqual((await deckOf(second)).progress, { waitingFor: 'turn' });
  assert.equal((await queueOf(first)).status, 409);

  // It is done: the slides are listed, and documents nothing could be read from are marked.
  await writeDeck(server.projectDir, a);
  laptop.send({ link: 'prepared', dir: a });
  assert.deepEqual(await laptop.next(), { link: 'prepare', dir: b, title: 'Second' });
  const deck = await deckOf(first);
  assert.equal(deck.status, 'ready');
  assert.equal(deck.slides.length, 2);
  assert.deepEqual(deck.documents.map((d) => [d.filename, d.pages, d.state]), [['notes.pdf', 3, 'read'], ['scan.pdf', null, 'empty']]);
  assert.equal((await owner.get(`/api/presentations/${first}/documents/${deck.documents[0].id}`)).status, 200);
  assert.equal(await (await owner.get(`/api/presentations/${first}/slides/2/image`)).text(), 'picture 2');

  const cookie = [...owner.jar].map(([k, v]) => `${k}=${v}`).join('; ');
  const page = await connect(`/api/presentations/${first}/talk`, { origin: server.origin, cookie });
  assert.deepEqual(await laptop.next(), { link: 'open', dir: a });
  assert.deepEqual((await deckOf(second)).progress, { waitingFor: 'talk' });
  assert.equal((await owner.del(`/api/presentations/${first}`)).status, 409);
  page.send({ type: 'end' });
  assert.deepEqual(await laptop.next(), { link: 'close' });
  assert.deepEqual(await laptop.next(), { link: 'prepare', dir: b, title: 'Second' });

  laptop.send({ link: 'not_prepared', dir: b, text: 'No room for the model.' });
  const failed = await until(async () => { const d = await deckOf(second); return d.status === 'attention' && d; });
  assert.equal(failed.statusNote, 'No room for the model.');
  await queueOf(second); // try again
  assert.equal((await laptop.next()).link, 'prepare');

  // Deleting it waits until the laptop has let go of the folder.
  const deleting = owner.del(`/api/presentations/${second}`);
  assert.deepEqual(await laptop.next(), { link: 'stop', dir: b });
  assert.ok(await stat(at(b)));
  laptop.send({ link: 'stopped', dir: b });
  assert.equal((await deleting).status, 200);
  await assert.rejects(stat(at(b)), /ENOENT/);
  assert.deepEqual(await laptop.next(), { link: 'keep', dirs: [a] });

  // Documents can come and go later, and each change is prepared again.
  await put(owner, `/api/presentations/${first}/documents?name=more.txt`, 'more');
  assert.equal((await deckOf(first)).documents.find((d) => d.filename === 'more.txt').state, 'new');
  const { id: scan } = deck.documents[1];
  assert.equal((await owner.del(`/api/presentations/${first}/documents/${scan}`)).status, 200);
  assert.deepEqual(await laptop.next(), { link: 'prepare', dir: a, title: 'First' });
  assert.deepEqual((await readdir(at(a, 'sources/documents'))).sort(), ['more.txt', 'notes.pdf']);
});

test('a preparation carries on through a lost connection, and one that finished meanwhile counts', async () => {
  const { rows } = await server.db.query("SELECT id, dir FROM presentations WHERE status = 'preparing'");
  const [{ id, dir }] = rows;
  laptop.socket.close();
  await until(async () => (await deckOf(id)).progress?.waitingFor === 'laptop');
  await connectLaptop({ job: { dir, step: 'index', part: 0 } });
  await until(async () => (await deckOf(id)).progress.step === 'index');
  laptop.socket.close();
  await until(async () => (await deckOf(id)).progress?.waitingFor === 'laptop');

  laptop = await connect('/api/presenter', { authorization: `Bearer ${presenterKey(server.config)}` });
  laptop.send({ link: 'prepared', dir });
  laptop.send({ link: 'hello', dir: null, job: null, prepares: true });
  assert.deepEqual(await laptop.next(), { link: 'keep', dirs: [dir] });
  await until(async () => (await deckOf(id)).status === 'ready');
  await assert.rejects(laptop.next(), /Nothing arrived/); // and it isn't prepared twice

  // One that was deleted in the meantime is stopped.
  const stray = dir.replace(id, '00000000-0000-4000-8000-000000000000');
  laptop.socket.close();
  await connectLaptop({ job: { dir: stray, step: 'index', part: 0 } });
  assert.deepEqual(await laptop.next(), { link: 'stop', dir: stray });
});

test('a large file arrives in pieces', async () => {
  const { id } = await json(owner.post('/api/presentations', { name: 'Pieces' }));
  const file = Buffer.concat([Buffer.from('%PDF'), Buffer.alloc(2_000_000, 7)]);
  const key = '11111111-2222-4333-8444-555555555555';
  const piece = (from, to) => owner.put(`/api/presentations/${id}/deck?name=big.pdf&upload=${key}&at=${from}&size=${file.length}`, file.subarray(from, to));
  assert.equal((await piece(0, 900_000)).status, 200);
  assert.equal((await piece(1_800_000, file.length)).status, 409); // one is missing
  assert.equal((await piece(0, 900_000)).status, 200);
  assert.equal((await piece(900_000, 1_800_000)).status, 200);
  assert.equal((await piece(900_000, 1_800_000)).status, 200); // sent again, because the answer was lost
  assert.deepEqual(await json(piece(1_800_000, file.length)), { filename: 'big.pdf' });
  assert.deepEqual(await readFile(at(await dirOf(id), 'sources/deck/big.pdf')), file);
  await owner.del(`/api/presentations/${id}`);
});

test('the laptop fetches the files with its key, and sends back only what a presentation has', async () => {
  const id = await upload('Files');
  const dir = await dirOf(id);
  const key = { authorization: `Bearer ${presenterKey(server.config)}` };
  const go = (what, query, options = {}) => fetch(new URL(`/api/presenter/${what}?${new URLSearchParams({ dir, ...query })}`, server.origin.replace('localhost', '127.0.0.1')), { headers: key, ...options });
  const give = (file, content = 'x') => go('file', { path: file, at: 0, size: content.length }, { method: 'PUT', body: content, headers: { ...key, 'content-type': 'application/octet-stream' } });
  assert.equal((await go('files')).status, 404); // only while it is being prepared
  await queueOf(id);
  assert.equal((await go('files', {}, { headers: {} })).status, 401);
  assert.deepEqual((await json(go('files'))).sources.map((f) => [f.path, f.size]), [['sources/deck/slides.pdf', PDF.length], ['sources/documents/notes.pdf', 10]]);
  assert.equal(await (await go('file', { path: 'sources/deck/slides.pdf' })).text(), PDF);
  assert.equal((await go('file', { path: 'sources/../../../secret.txt' })).status, 404);
  assert.equal((await go('files', { dir: '../secret.txt' })).status, 404);
  assert.equal((await give('slides/slide_001.png', 'picture')).status, 200);
  assert.equal(await readFile(at(dir, 'slides/slide_001.png'), 'utf8'), 'picture');
  assert.deepEqual((await json(go('files'))).made, { 'slides/slide_001.png': 7 });
  for (const wrong of ['sources/deck/slides.pdf', '../x.png', 'slides/../../slide_001.png', 'live/deck.json']) assert.equal((await give(wrong)).status, 400);
  await owner.del(`/api/presentations/${id}`);
});

test('a new presentation of somebody else speaks in their own voice, or in one that is nobody\'s', async () => {
  laptop.socket.close();
  const { id } = await json(friend.post('/api/presentations', { name: 'Theirs' }));
  await put(friend, `/api/presentations/${id}/deck?name=slides.pdf`, PDF);
  await friend.go('/api/me', { method: 'PATCH', body: { name: 'Fred' } });
  const { rows: [user] } = await server.db.query('SELECT id FROM users WHERE email = $1', [FRIEND]);
  await server.db.query("INSERT INTO voices (user_id, status, passage, recording) VALUES ($1, 'ready', '{}', 'sound')", [user.id]);
  await friend.post(`/api/presentations/${id}/prepare`);
  await connectLaptop({ voices: true });
  const dir = await dirOf(id);
  assert.deepEqual(await laptop.next(), { link: 'prepare', dir, title: 'Theirs', voice: { id: 'michael', name: 'michael' }, presenter: 'Fred' });
  await writeDeck(server.projectDir, dir);
  laptop.send({ link: 'prepared', dir });
  const job = await laptop.next();
  assert.equal(job.link, 'speak');
  assert.deepEqual(job.items.map((i) => i.n), [1, 2]);
  assert.equal((await deckOf(id, friend)).recordingVoice, true);
});
