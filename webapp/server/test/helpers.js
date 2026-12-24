import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import WebSocket from 'ws';
import { createAccounts } from '../src/accounts.js';
import { createApp, readSession, readWatchSession } from '../src/app.js';
import { createPool, migrate } from '../src/db.js';
import { createFiles } from '../src/files.js';
import { createGoogle } from '../src/google.js';
import { createLibrary } from '../src/library.js';
import { createTalks } from '../src/talks.js';
import { createVoices } from '../src/voices.js';

const DATABASE = process.env.TEST_DATABASE_URL;
if (!DATABASE) throw new Error('Set TEST_DATABASE_URL to an empty database that the tests may wipe.');

export const OWNER = 'owner@example.com';
export const FRIEND = 'friend@example.com';

/** A second of 16-bit mono sound that gets louder. */
export function wav(samples = 24_000) {
  const data = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i += 1) data.writeInt16LE(Math.round(Math.sin(i / 5) * 20_000 * (i / samples)), i * 2);
  const head = Buffer.alloc(44);
  head.write('RIFF', 0); head.writeUInt32LE(36 + data.length, 4); head.write('WAVEfmt ', 8);
  head.writeUInt32LE(16, 16); head.writeUInt16LE(1, 20); head.writeUInt16LE(1, 22);
  head.writeUInt32LE(24_000, 24); head.writeUInt32LE(48_000, 28); head.writeUInt16LE(2, 32); head.writeUInt16LE(16, 34);
  head.write('data', 36); head.writeUInt32LE(data.length, 40);
  return Buffer.concat([head, data]);
}

export async function writeDeck(preparedDir, folder, { slides = 2, narrated = slides } = {}) {
  const at = (f) => path.join(preparedDir, folder, f);
  await mkdir(at('slides'), { recursive: true });
  await mkdir(at('audio'), { recursive: true });
  const numbers = Array.from({ length: slides }, (_, i) => i + 1);
  for (const n of numbers) await writeFile(at(`slides/slide_00${n}.png`), `picture ${n}`);
  for (const n of numbers.slice(0, narrated)) await writeFile(at(`audio/slide_00${n}.wav`), wav());
  await writeFile(at('slides.json'), JSON.stringify(numbers.map((n) => ({ n, title: `Title ${n}` }))));
  await writeFile(at('audio/narration.json'), JSON.stringify(Object.fromEntries(numbers.slice(0, narrated).map((n) => [n, { seconds: 1, captions: [[0, `Words ${n}`]] }]))));
  await writeFile(at('chunks.jsonl'), `${JSON.stringify({ kind: 'doc', source: 'notes.pdf', page: 3 })}\n`);
  await writeFile(at('manifest.json'), JSON.stringify({ docs: ['/home/somebody/presenter/sources/deck/notes.pdf', '/home/somebody/presenter/sources/deck/page.html'] }));
}

export async function startServer(options = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), 'lectern-test-'));
  const preparedDir = path.join(dir, 'prepared');
  const sourcesDir = path.join(dir, 'sources');
  const clientDir = path.join(dir, 'client');
  await mkdir(preparedDir);
  await mkdir(path.join(sourcesDir, 'deck'), { recursive: true });
  await mkdir(path.join(dir, 'data/users'), { recursive: true });
  await mkdir(path.join(clientDir, 'assets'), { recursive: true });
  await writeFile(path.join(sourcesDir, 'deck/notes.pdf'), '%PDF notes');
  await writeFile(path.join(sourcesDir, 'deck/page.html'), '<script>1</script>');
  await writeFile(path.join(clientDir, 'index.html'), '<title>Lectern</title>');
  await writeFile(path.join(dir, 'secret.txt'), 'secret');

  const db = createPool(DATABASE);
  await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public');
  await migrate(db);

  const config = {
    secret: 'x'.repeat(40), ownerEmail: OWNER, invited: new Set([OWNER, FRIEND]),
    isHttps: false, isLocal: true, trustProxy: 0, projectDir: dir, clientDir, google: null, ...options.config,
  };
  const sent = [];
  const mailer = { mode: async () => options.mailMode ?? 'ready', sendCode: async (email, code) => { sent.push({ email, code }); } };
  const accounts = createAccounts({ db, config, mailer });
  const files = createFiles({ config });
  const library = createLibrary({ db, config, files });
  const ownerId = await accounts.ensureOwner();

  // The port is only known once listening, and the address is needed before that.
  let app;
  const server = await new Promise((resolve) => {
    const s = (options.createServer)((req, res) => app(req, res)).listen(0, '127.0.0.1', () => resolve(s));
  });
  config.origin = `http://localhost:${server.address().port}`;
  const voices = createVoices({ db, config, retryMs: 50 });
  voices.setFree(true);
  const talks = createTalks({ config, db, accounts, library, voices, readSession: (req) => readSession(config, req), readWatchSession: (req) => readWatchSession(config, req), graceMs: options.graceMs, room: options.room });
  app = createApp({ config, db, accounts, library, files, talks, voices, mailer, ownerId, google: createGoogle(config) });
  talks.attach(server);

  return {
    config, db, accounts, library, ownerId, sent, preparedDir, projectDir: dir, talks, origin: config.origin,
    async close() {
      talks.close();
      voices.close();
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
      await db.end();
      await rm(dir, { recursive: true, force: true });
    },
  };
}

/** A browser as far as the server can tell: it keeps cookies and sends its address. */
export function browser(origin) {
  const jar = new Map();
  async function go(url, { method = 'GET', body, raw, headers = {}, ...rest } = {}) {
    const res = await fetch(new URL(url, origin.replace('localhost', '127.0.0.1')), {
      method, redirect: 'manual',
      headers: {
        ...(method === 'GET' ? {} : { origin, 'content-type': 'application/json' }),
        cookie: [...jar].map(([k, v]) => `${k}=${v}`).join('; '), ...headers,
      },
      body: raw ?? (body && JSON.stringify(body)), ...rest,
    });
    for (const line of res.headers.getSetCookie()) {
      const [, name, value] = line.match(/^([^=]+)=([^;]*)/);
      if (value) jar.set(name, value); else jar.delete(name);
    }
    return res;
  }
  return {
    jar, go,
    get: (url, headers) => go(url, { headers }),
    put: (url, content) => go(url, { method: 'PUT', raw: content, headers: { 'content-type': 'application/octet-stream' } }),
    del: (url) => go(url, { method: 'DELETE' }),
    post: (url, body = {}, headers) => go(url, { method: 'POST', body, headers }),
  };
}

export async function signIn(server, email = OWNER, name) {
  const b = browser(server.origin);
  await b.post('/api/auth/code', { email, name });
  const res = await b.post('/api/auth/verify', { code: server.sent.at(-1).code });
  if (res.status !== 200) throw new Error(`Sign-in failed: ${await res.text()}`);
  return b;
}

/** Makes websockets whose messages can be waited for one at a time. */
export function connector(server) {
  const open = [];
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
  return { connect, closeAll: () => open.forEach((c) => c.socket.terminate()) };
}
