import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { FRIEND, browser, signIn, startServer, wav, writeDeck } from './helpers.js';

let server;
let owner;
let deck;
before(async () => {
  server = await startServer({ createServer });
  await writeDeck(server.preparedDir, 'my-deck');
  await writeDeck(server.preparedDir, 'half', { slides: 3, narrated: 1 });
  await server.library.refresh(server.ownerId, { force: true });
  owner = await signIn(server);
  const all = await (await owner.get('/api/presentations')).json();
  deck = all.find((p) => p.name === 'My deck');
});
after(() => server.close());

test('prepared decks show up with their real numbers', async () => {
  const full = await (await owner.get(`/api/presentations/${deck.id}`)).json();
  assert.equal(full.status, 'ready');
  assert.equal(full.seconds, 2);
  assert.equal(full.peaks.length, 40);
  assert.equal(full.peaks.at(-1), 1);
  assert.deepEqual(full.slides[1], { n: 2, title: 'Title 2', seconds: 1, captions: [[0, 'Words 2']] });
  assert.deepEqual(full.documents.map((d) => [d.filename, d.pages]), [['notes.pdf', 3], ['page.html', null]]);
  const all = await (await owner.get('/api/presentations')).json();
  assert.match(all.find((p) => p.name === 'Half').statusNote, /^2 of 3 slides/);
});

test('sound can be played from the middle', async () => {
  const res = await owner.get(`/api/presentations/${deck.id}/slides/1/audio`, { range: 'bytes=100-199' });
  assert.equal(res.status, 206);
  assert.deepEqual(Buffer.from(await res.arrayBuffer()), wav().subarray(100, 200));
});

test('only PDFs open in the browser', async () => {
  const { documents } = await (await owner.get(`/api/presentations/${deck.id}`)).json();
  const [pdf, html] = await Promise.all(documents.map((d) => owner.get(`/api/presentations/${deck.id}/documents/${d.id}`)));
  assert.equal(pdf.headers.get('content-type'), 'application/pdf');
  assert.equal(await pdf.text(), '%PDF notes');
  assert.match(html.headers.get('content-disposition'), /^attachment/);
});

test('nobody else can see a deck or its files', async () => {
  const friend = await signIn(server, FRIEND);
  assert.deepEqual(await (await friend.get('/api/presentations')).json(), []);
  const { documents } = await (await owner.get(`/api/presentations/${deck.id}`)).json();
  const paths = ['', '/slides/1/image', '/slides/1/audio', `/documents/${documents[0].id}`];
  for (const p of paths) {
    assert.equal((await friend.get(`/api/presentations/${deck.id}${p}`)).status, 404);
    assert.equal((await browser(server.origin).get(`/api/presentations/${deck.id}${p}`)).status, 401);
  }
});

test('a document path cannot reach outside the sources folder', async () => {
  const { rows } = await server.db.query(
    "INSERT INTO documents (presentation_id, filename, path) VALUES ($1, 'x.pdf', '../secret.txt') RETURNING id", [deck.id]);
  assert.equal((await owner.get(`/api/presentations/${deck.id}/documents/${rows[0].id}`)).status, 404);
  await server.db.query('DELETE FROM documents WHERE id = $1', [rows[0].id]);
});

test('a deck prepared again is read again, and a removed one is marked', async () => {
  await writeDeck(server.preparedDir, 'half', { slides: 3 });
  await server.library.refresh(server.ownerId, { force: true });
  await writeFile(path.join(server.preparedDir, 'my-deck/slides.json'), '{ half written');
  await server.library.refresh(server.ownerId, { force: true });
  let all = await (await owner.get('/api/presentations')).json();
  assert.deepEqual(all.map((p) => p.status), ['ready', 'ready']);
  await rm(path.join(server.preparedDir, 'half'), { recursive: true });
  await server.library.refresh(server.ownerId, { force: true });
  all = await (await owner.get('/api/presentations')).json();
  assert.equal(all.find((p) => p.name === 'Half').status, 'attention');
  assert.equal(all.find((p) => p.name === 'My deck').id, deck.id);
});

test('pages load at any address, and unknown API addresses are 404', async () => {
  assert.match(await (await browser(server.origin).get('/presentations/anything')).text(), /Lectern/);
  assert.equal((await owner.get('/api/nothing')).status, 404);
  assert.equal((await owner.get('/api/presentations/not-an-id')).status, 404);
});
