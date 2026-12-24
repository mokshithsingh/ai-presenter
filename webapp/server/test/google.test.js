import assert from 'node:assert/strict';
import { createHash, createSign, generateKeyPairSync } from 'node:crypto';
import { createServer } from 'node:http';
import { after, before, beforeEach, test } from 'node:test';
import WebSocket from 'ws';
import { FRIEND, OWNER, browser, signIn, startServer, writeDeck } from './helpers.js';

// A small stand-in for Google that signs real tokens and checks PKCE.
const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const b64 = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
let person;
let pending;
let issuer;
const fake = createServer(async (req, res) => {
  const reply = (value) => res.setHeader('content-type', 'application/json').end(JSON.stringify(value));
  if (req.url === '/.well-known/openid-configuration') {
    return reply({ issuer, authorization_endpoint: `${issuer}/auth`, token_endpoint: `${issuer}/token`, jwks_uri: `${issuer}/keys`,
      response_types_supported: ['code'], id_token_signing_alg_values_supported: ['RS256'], code_challenge_methods_supported: ['S256'] });
  }
  if (req.url === '/keys') return reply({ keys: [{ ...publicKey.export({ format: 'jwk' }), kid: 'k', alg: 'RS256', use: 'sig' }] });
  let body = '';
  for await (const chunk of req) body += chunk;
  const verifier = new URLSearchParams(body).get('code_verifier');
  if (createHash('sha256').update(verifier).digest('base64url') !== pending.get('code_challenge')) {
    res.statusCode = 400;
    return reply({ error: 'invalid_grant' });
  }
  const now = Math.floor(Date.now() / 1000);
  const token = `${b64({ alg: 'RS256', kid: 'k' })}.${b64({ iss: issuer, aud: 'client', iat: now, exp: now + 300, nonce: pending.get('nonce'), ...person })}`;
  const signature = createSign('RSA-SHA256').update(token).sign(privateKey, 'base64url');
  reply({ access_token: 'a', token_type: 'Bearer', id_token: `${token}.${signature}` });
});

let server;
before(async () => {
  await new Promise((resolve) => fake.listen(0, '127.0.0.1', resolve));
  issuer = `http://127.0.0.1:${fake.address().port}`;
  server = await startServer({ createServer, config: { google: { clientId: 'client', clientSecret: 'secret', issuer } } });
});
after(async () => { await server.close(); fake.closeAllConnections(); fake.close(); });
beforeEach(() => server.db.query('DELETE FROM users WHERE id <> $1', [server.ownerId])
  .then(() => server.db.query('UPDATE users SET google_sub = NULL, name = NULL')));

async function withGoogle(claims, { state, watch } = {}) {
  person = { sub: 'g-1', email: FRIEND, email_verified: true, name: 'Google Name', ...claims };
  const b = browser(server.origin);
  const start = await b.get(`/api/auth/google/start${watch ? `?watch=${watch}` : ''}`);
  const url = new URL(start.headers.get('location'));
  pending = url.searchParams;
  assert.equal(pending.get('redirect_uri'), `${server.origin}/api/auth/google/callback`);
  const back = await b.get(`/api/auth/google/callback?code=abc&state=${state ?? pending.get('state')}`);
  return { b, to: back.headers.get('location') };
}

test('an invited Google account signs in', async () => {
  const { b, to } = await withGoogle({});
  assert.equal(to, '/home');
  assert.deepEqual(await (await b.get('/api/me')).json(), { name: 'Google Name', email: FRIEND });
});

test('Google joins the account that an emailed code made', async () => {
  const { to } = await withGoogle({ email: OWNER });
  assert.equal(to, '/home');
  const { rows } = await server.db.query('SELECT id, google_sub FROM users WHERE email = $1', [OWNER]);
  assert.deepEqual(rows, [{ id: server.ownerId, google_sub: 'g-1' }]);
});

test('Google accounts that should not get in are turned away', async () => {
  assert.equal((await withGoogle({ email: 'stranger@example.com' })).to, '/login?problem=not_invited');
  assert.equal((await withGoogle({ email_verified: false })).to, '/login?problem=google_unverified');
  assert.equal((await withGoogle({}, { state: 'forged' })).to, '/login?problem=google');
  await withGoogle({ email: OWNER });
  assert.equal((await withGoogle({ email: OWNER, sub: 'g-2' })).to, '/login?problem=google_mismatch');
  assert.equal((await browser(server.origin).get('/api/auth/google/callback?code=a&state=b')).headers.get('location'), '/login?problem=google');
});

test('from a viewer’s link, any Google account may watch, and gets no account', async () => {
  await writeDeck(server.preparedDir, 'deck');
  await server.library.refresh(server.ownerId, { force: true });
  const owner = await signIn(server);
  const [{ id }] = await (await owner.get('/api/presentations')).json();
  const socket = new WebSocket(`${server.origin.replace('http://localhost', 'ws://127.0.0.1')}/api/presentations/${id}/talk`, {
    headers: { origin: server.origin, cookie: [...owner.jar].map(([k, v]) => `${k}=${v}`).join('; ') } });
  const { token } = await new Promise((resolve) => {
    socket.on('message', (data) => { const message = JSON.parse(data); if (message.type === 'link') resolve(message); });
  });
  const { b, to } = await withGoogle({ email: 'viewer@example.com' }, { watch: token });
  assert.equal(to, `/watch/${token}`);
  assert.deepEqual((await (await b.get(`/api/watch/${token}`)).json()).me, { name: 'Google Name', email: 'viewer@example.com' });
  assert.equal((await b.get('/api/me')).status, 401);
  assert.equal((await withGoogle({ email: 'viewer@example.com' }, { watch: 'https://evil.example' })).to, '/login?problem=not_invited');
  assert.equal((await withGoogle({ email_verified: false }, { watch: token })).to, `/watch/${token}?problem=google_unverified`);
  socket.terminate();
});
