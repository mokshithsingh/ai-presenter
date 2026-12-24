import assert from 'node:assert/strict';
import { test } from 'node:test';
import { loadConfig } from '../src/config.js';

const good = { DATABASE_URL: 'postgres://x', APP_SECRET: 'x'.repeat(32), OWNER_EMAIL: 'Me@Example.com', PUBLIC_URL: 'http://localhost:8080' };

test('the keys can be left empty', () => {
  const config = loadConfig({ ...good, GOOGLE_CLIENT_ID: '', GOOGLE_CLIENT_SECRET: '', GMAIL_ADDRESS: '', GMAIL_APP_PASSWORD: '' });
  assert.deepEqual([config.google, config.gmail, config.origin], [null, null, 'http://localhost:8080']);
});

test('invited people and the spaced Gmail password are read', () => {
  const config = loadConfig({ ...good, INVITED_EMAILS: 'a@b.co, C@D.co', GMAIL_ADDRESS: 'x@gmail.com', GMAIL_APP_PASSWORD: 'abcd efgh ijkl mnop' });
  assert.deepEqual([...config.invited], ['me@example.com', 'a@b.co', 'c@d.co']);
  assert.equal(config.gmail.password, 'abcdefghijklmnop');
});

test('mistakes are named, without showing the values', () => {
  assert.throws(() => loadConfig({ ...good, OWNER_EMAIL: '', PUBLIC_URL: 'http://lectern.example', GOOGLE_CLIENT_SECRET: 'hush' }), (err) =>
    /OWNER_EMAIL is empty/.test(err.message) && /https/.test(err.message) && /filled in together/.test(err.message) && !/hush/.test(err.message));
});
