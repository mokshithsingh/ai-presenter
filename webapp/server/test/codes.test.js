import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { after, before, beforeEach, test } from 'node:test';
import { FRIEND, OWNER, browser, signIn, startServer } from './helpers.js';

let server;
before(async () => { server = await startServer({ createServer }); });
after(() => server.close());
beforeEach(async () => {
  await server.db.query('DELETE FROM login_codes; DELETE FROM sessions; DELETE FROM users WHERE id <> \'' + server.ownerId + '\'');
  server.config.invited = new Set([OWNER, FRIEND]);
  server.sent.length = 0;
});

const wrongFor = (code) => String((Number(code) + 1) % 1_000_000).padStart(6, '0');

test('an emailed code signs a person in, and signing out ends it', async () => {
  const b = await signIn(server, ` ${FRIEND.toUpperCase()} `, 'A  Friend');
  assert.deepEqual(await (await b.get('/api/me')).json(), { name: 'A Friend', email: FRIEND });
  const old = [...b.jar][0];
  await b.post('/api/auth/signout');
  b.jar.set(...old);
  assert.equal((await b.get('/api/me')).status, 401);
});

test('a code works once, and only in the browser that asked', async () => {
  const b = browser(server.origin);
  await b.post('/api/auth/code', { email: OWNER });
  const cookies = new Map(b.jar);
  const { code } = server.sent[0];
  assert.equal((await browser(server.origin).post('/api/auth/verify', { code })).status, 400);
  assert.equal((await b.post('/api/auth/verify', { code })).status, 200);
  const again = browser(server.origin);
  for (const [k, v] of cookies) again.jar.set(k, v);
  assert.equal((await again.post('/api/auth/verify', { code })).status, 400);
});

test('five wrong tries end a code, even when sent at once', async () => {
  const b = browser(server.origin);
  await b.post('/api/auth/code', { email: OWNER });
  const { code } = server.sent[0];
  const first = await (await b.post('/api/auth/verify', { code: wrongFor(code) })).json();
  assert.deepEqual([first.error, first.left], ['wrong', 4]);
  const rest = await Promise.all(Array.from({ length: 12 }, () => b.post('/api/auth/verify', { code: wrongFor(code) }).then((r) => r.json())));
  assert.equal(rest.filter((r) => r.error === 'wrong').length, 3);
  assert.equal((await b.post('/api/auth/verify', { code })).status, 400);
});

test('an expired code does not work', async () => {
  const b = browser(server.origin);
  await b.post('/api/auth/code', { email: OWNER });
  await server.db.query("UPDATE login_codes SET expires_at = now() - interval '1 second'");
  const res = await b.post('/api/auth/verify', { code: server.sent[0].code });
  assert.equal((await res.json()).error, 'expired');
});

test('an address that is not invited gets the same replies and no email', async () => {
  const replies = [];
  for (const email of [OWNER, 'stranger@example.com']) {
    const b = browser(server.origin);
    const asked = await b.post('/api/auth/code', { email });
    const again = await (await b.post('/api/auth/code', { email })).json();
    const code = email === OWNER ? wrongFor(server.sent[0].code) : '123456';
    const wrong = await (await b.post('/api/auth/verify', { code })).json();
    replies.push([asked.status, await asked.json(), again.error, wrong]);
  }
  assert.deepEqual(replies[0], replies[1]);
  assert.deepEqual(server.sent.map((m) => m.email), [OWNER]);
});

test('new codes wait a minute, and stop after five in an hour', async () => {
  const b = browser(server.origin);
  await b.post('/api/auth/code', { email: OWNER });
  const soon = await b.post('/api/auth/code', { email: OWNER });
  assert.equal(soon.status, 429);
  assert.ok((await soon.json()).wait > 50);
  for (let i = 0; i < 4; i += 1) {
    await server.db.query("UPDATE login_codes SET created_at = created_at - interval '2 minutes'");
    assert.equal((await b.post('/api/auth/code', { email: OWNER })).status, 200);
  }
  await server.db.query("UPDATE login_codes SET created_at = created_at - interval '2 minutes'");
  assert.equal((await (await b.post('/api/auth/code', { email: OWNER })).json()).error, 'too_many');
});

test('taking somebody off the invite list signs them out', async () => {
  const b = await signIn(server, FRIEND);
  server.config.invited = new Set([OWNER]);
  assert.equal((await b.get('/api/me')).status, 401);
});

test('another website cannot act for a signed-in person', async () => {
  const b = await signIn(server);
  assert.equal((await b.post('/api/auth/signout', {}, { origin: 'https://evil.example' })).status, 403);
  assert.equal((await b.get('/api/me')).status, 200);
});

test('codes and session tokens are not stored in readable form', async () => {
  const b = await signIn(server);
  const codes = await server.db.query('SELECT code_hash FROM login_codes');
  const sessions = await server.db.query('SELECT token_hash FROM sessions');
  assert.match(codes.rows[0].code_hash, /^[0-9a-f]{64}$/);
  assert.notEqual(sessions.rows[0].token_hash, b.jar.get('lectern_session'));
});
