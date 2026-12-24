import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createMailer } from '../src/mailer.js';

const gmail = { address: 'lectern@gmail.com', password: 'secret' };

test('without Gmail, codes are printed on localhost and switched off online', async () => {
  assert.equal(await createMailer({ gmail: null, isLocal: true }).mode(), 'log');
  assert.equal(await createMailer({ gmail: null, isLocal: false }).mode(), 'off');
});

test('with Gmail, the code goes to the right person', async () => {
  const sent = [];
  const mailer = createMailer({ gmail }, { verify: async () => true, sendMail: async (m) => { sent.push(m); } });
  assert.equal(await mailer.mode(), 'ready');
  await mailer.sendCode('me@example.com', '012345');
  assert.equal(sent[0].to, 'me@example.com');
  assert.match(sent[0].text, /012345/);
});

test('a refused app password is noticed', async () => {
  const mailer = createMailer({ gmail }, { verify: async () => { throw new Error('535 not accepted'); } });
  assert.equal(await mailer.mode(), 'failed');
});
