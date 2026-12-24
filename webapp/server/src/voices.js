import { createHmac, randomInt, randomUUID } from 'node:crypto';
import { transaction } from './db.js';
import { PublicError, sameText } from './security.js';

const RATE = 24_000; // what the voice model on the laptop works with
const MIN_SECONDS = 8;
export const MAX_SECONDS = 21; // keeps a recording below nginx's limit of 1 MB
const PASSAGE_MINUTES = 30;
const RETRY_MS = 20_000;
const STOCK_VOICE = 'michael'; // one that comes with Pocket TTS
const MAX_AUDIO = 60 * 1024 * 1024; // for one slide

// About 15 seconds each. The three words at the end are different every time, so that an old
// recording of somebody can't be played instead of reading it.
const PASSAGES = [
  'Good morning, and thank you all for coming. Today I want to show you what we built, why it matters, and what happens next. Do you have questions? Please ask them at any time.',
  'Welcome, everyone. We started this project with one simple idea, and it grew faster than we expected. Shall we look at the results together? I think you will be surprised.',
  'Hello, and thanks for joining me. Over the next few minutes we will look at the problem, the plan, and the numbers behind it. Ready? Then let us begin with the first slide.',
];
const WORDS = ['river', 'candle', 'eleven', 'garden', 'silver', 'monkey', 'window', 'purple', 'thunder', 'basket', 'coffee', 'mountain', 'pepper',
  'summer', 'ticket', 'hammer', 'orange', 'bicycle', 'doctor', 'winter', 'yellow', 'kitchen', 'seventy', 'dragon', 'pillow', 'island', 'butter', 'rocket'];

const SAMPLE = ['Hello, this is how I sound when I present for you.', 'I will tell your story slide by slide, and stop when somebody has a question.', 'Shall we begin?'];

/** The sentences of a slide are what its captions say. */
const sentencesOf = (captions) => captions.map(([, sentence]) => sentence);
const SAME_WORDS = `jsonb_path_query_array(s.captions, '$[*][1]') = jsonb_path_query_array(t.captions, '$[*][1]')`;

function wavOf(pcm) {
  const head = Buffer.alloc(44);
  head.write('RIFF', 0); head.writeUInt32LE(36 + pcm.length, 4); head.write('WAVEfmt ', 8);
  head.writeUInt32LE(16, 16); head.writeUInt16LE(1, 20); head.writeUInt16LE(1, 22);
  head.writeUInt32LE(RATE, 24); head.writeUInt32LE(RATE * 2, 28); head.writeUInt16LE(2, 32); head.writeUInt16LE(16, 34);
  head.write('data', 36); head.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([head, pcm]);
}

/** Takes away what a presentation said in another voice and is no longer right, because its scripts changed. */
export async function checkNarration(tx, presentationId) {
  await tx.query(
    `DELETE FROM narrations t WHERE t.presentation_id = $1
       AND NOT EXISTS (SELECT 1 FROM slides s WHERE s.presentation_id = $1 AND s.n = t.n AND ${SAME_WORDS})`, [presentationId]);
  // Until the new parts are recorded, it speaks with the voice it was prepared with.
  await tx.query(
    `UPDATE presentations p SET voice_wanted = COALESCE(voice_wanted, voice_id), voice_queued_at = now(), voice_id = NULL
     WHERE id = $1 AND voice_id IS NOT NULL AND EXISTS (
       SELECT 1 FROM slides s WHERE s.presentation_id = p.id
         AND NOT EXISTS (SELECT 1 FROM narrations t WHERE t.presentation_id = p.id AND t.voice_id = p.voice_id AND t.n = s.n))`, [presentationId]);
}

/**
 * People's own voices. The recordings are kept here. The laptop makes speech with them, one job at a
 * time and only while no talk is open, and keeps nothing.
 */
export function createVoices({ db, config, retryMs = RETRY_MS }) {
  let laptop = null; // { send, canSpeak }
  let free = false; // no talk is open
  let job = null; // { key, voiceId, presentationId (none for a sample), pieces, done }
  let looking = null;
  let queue = Promise.resolve(); // what the laptop says is handled in order

  // ---- The laptop ----

  async function nextJob() {
    const { rows: [draft] } = await db.query("SELECT id, passage, recording FROM voices WHERE status = 'making' ORDER BY created_at LIMIT 1");
    if (draft) return { voiceId: draft.id, recording: draft.recording, check: draft.passage, items: [{ n: 0, sentences: SAMPLE }] };
    const { rows: [deck] } = await db.query(
      `SELECT p.id, p.voice_wanted, v.recording FROM presentations p JOIN voices v ON v.id = p.voice_wanted
       WHERE p.status = 'ready' ORDER BY p.voice_queued_at LIMIT 1`);
    if (!deck) return null;
    const { rows } = await db.query(
      `SELECT s.n, s.captions FROM slides s WHERE s.presentation_id = $1
         AND NOT EXISTS (SELECT 1 FROM narrations t WHERE t.presentation_id = $1 AND t.voice_id = $2 AND t.n = s.n) ORDER BY s.n`,
      [deck.id, deck.voice_wanted]);
    if (!rows.length) {
      await useNarration(deck.id, deck.voice_wanted);
      return nextJob();
    }
    return { voiceId: deck.voice_wanted, presentationId: deck.id, recording: deck.recording, items: rows.map((s) => ({ n: s.n, sentences: sentencesOf(s.captions) })) };
  }

  /** Gives the laptop something to do, if there is anything and it has the time. */
  function poke() {
    looking ??= look().catch((err) => console.error('Could not start work on a voice:', err.message)).finally(() => { looking = null; });
    return looking;
  }

  async function look() {
    const ready = () => laptop?.canSpeak && free && !job;
    if (!ready()) return;
    const found = await nextJob();
    if (!found || !ready()) return;
    const { recording, items, check, ...rest } = found;
    job = { ...rest, key: randomUUID(), pieces: [], size: 0 };
    laptop.send({ link: 'speak', job: job.key, recording: recording.toString('base64'), items, check });
  }

  function dropJob(fits = () => true) {
    if (!job || !fits(job)) return;
    laptop?.send({ link: 'quiet', job: job.key });
    job = null;
  }

  async function hear(message) {
    if (message.job !== job?.key) return;
    const mine = job;
    if (message.link === 'spoken') {
      const piece = Buffer.from(message.data, 'base64');
      mine.size += piece.length;
      if (mine.size > MAX_AUDIO) throw new Error('too much sound for one slide');
      mine.pieces.push(piece);
      if (!message.last) return;
      const audio = Buffer.concat(mine.pieces);
      Object.assign(mine, { pieces: [], size: 0 });
      await keep(mine, message, audio);
    } else if (message.link === 'spoke') {
      if (job === mine) job = null;
      if (mine.presentationId) await useNarration(mine.presentationId, mine.voiceId);
      poke();
    } else if (message.link === 'not_spoken') {
      if (job === mine) job = null;
      if (message.later) return; // the laptop is busy with something else
      await giveUp(mine, String(message.text ?? 'Something went wrong on the laptop.').slice(0, 300));
      poke();
    }
  }

  async function keep({ voiceId, presentationId }, { n, seconds, captions, peaks }, audio) {
    if (!presentationId) {
      await db.query("UPDATE voices SET sample = $2, status = 'review' WHERE id = $1 AND status = 'making'", [voiceId, audio]);
      return;
    }
    // Nothing is saved if the voice or the presentation went away meanwhile.
    await db.query(
      `INSERT INTO narrations (presentation_id, voice_id, n, seconds, captions, peaks, audio)
       SELECT p.id, v.id, $3, $4, $5, $6, $7 FROM presentations p, voices v WHERE p.id = $1 AND v.id = $2 AND p.voice_wanted = v.id
       ON CONFLICT (presentation_id, voice_id, n) DO NOTHING`,
      [presentationId, voiceId, n, seconds, JSON.stringify(captions), peaks && JSON.stringify(peaks), audio]);
  }

  async function giveUp({ voiceId, presentationId }, text) {
    if (presentationId) await db.query('UPDATE presentations SET voice_wanted = NULL, voice_note = $3 WHERE id = $1 AND voice_wanted = $2', [presentationId, voiceId, text]);
    else await db.query("UPDATE voices SET status = 'failed', note = $2 WHERE id = $1 AND status = 'making'", [voiceId, text]);
  }

  /** Switches a presentation to a voice, once every slide is recorded in it. */
  const useNarration = (presentationId, voiceId) => transaction(db, async (tx) => {
    await tx.query('SELECT 1 FROM presentations WHERE id = $1 FOR UPDATE', [presentationId]);
    await checkNarration(tx, presentationId);
    const { rows } = await tx.query(
      `UPDATE presentations p SET voice_id = voice_wanted, voice_wanted = NULL, voice_note = NULL
       WHERE id = $1 AND voice_wanted = $2 AND NOT EXISTS (
         SELECT 1 FROM slides s WHERE s.presentation_id = p.id
           AND NOT EXISTS (SELECT 1 FROM narrations t WHERE t.presentation_id = p.id AND t.voice_id = $2 AND t.n = s.n))
       RETURNING owner_id, name`, [presentationId, voiceId]);
    if (!rows[0]) return; // changed meanwhile, so the rest is still to do
    await tx.query('DELETE FROM narrations WHERE presentation_id = $1 AND voice_id <> $2', [presentationId, voiceId]);
    await forgetUnused(tx, rows[0].owner_id);
    await tx.query("INSERT INTO activity (user_id, presentation_id, kind, message) VALUES ($1, $2, 'ready', $3)",
      [rows[0].owner_id, presentationId, `${rows[0].name} now speaks in your voice.`]);
  });

  const forgetUnused = (tx, userId) => tx.query(
    `DELETE FROM voices v WHERE user_id = $1 AND status = 'earlier'
       AND NOT EXISTS (SELECT 1 FROM presentations p WHERE v.id IN (p.voice_id, p.voice_wanted))`, [userId]);

  // ---- The page ----

  const sign = (userId, text) => createHmac('sha256', config.secret).update(`passage:${userId}:${text}`).digest('base64url');

  /** Something to read aloud, and a token that says that this person was given it just now. */
  function passage(userId) {
    const words = new Set();
    while (words.size < 3) words.add(WORDS[randomInt(WORDS.length)]);
    const [a, b, c] = words;
    const text = `${PASSAGES[randomInt(PASSAGES.length)]} My three words are ${a}, ${b} and ${c}.`;
    const body = Buffer.from(JSON.stringify({ text, words: [...words], until: Date.now() + PASSAGE_MINUTES * 60_000 })).toString('base64url');
    return { text, token: `${body}.${sign(userId, body)}`, maxSeconds: MAX_SECONDS };
  }

  function readPassage(userId, token) {
    const [body = '', mac = ''] = String(token ?? '').split('.');
    if (sameText(mac, sign(userId, body))) {
      const { until, ...read } = JSON.parse(Buffer.from(body, 'base64url'));
      if (until > Date.now()) return read;
    }
    throw new PublicError(400, 'old_text', 'That text is too old. Read the new one.');
  }

  /** Takes a recording: 16-bit mono sound at 24 kHz. */
  async function record(userId, token, pcm) {
    const read = readPassage(userId, token);
    if (!Buffer.isBuffer(pcm) || pcm.length % 2) throw new PublicError(400, 'sound', 'The recording didn’t arrive whole. Try again.');
    const seconds = pcm.length / 2 / RATE;
    if (seconds < MIN_SECONDS) throw new PublicError(400, 'short', 'That was too short. Read the whole text.');
    if (seconds > MAX_SECONDS + 0.5) throw new PublicError(400, 'long', 'That was too long. Read the text without long pauses.');
    await transaction(db, async (tx) => {
      await tx.query('SELECT 1 FROM users WHERE id = $1 FOR UPDATE', [userId]);
      await tx.query("DELETE FROM voices WHERE user_id = $1 AND status IN ('making', 'review', 'failed')", [userId]);
      await tx.query('INSERT INTO voices (user_id, passage, recording) VALUES ($1, $2, $3)', [userId, JSON.stringify(read), wavOf(pcm)]);
    });
    await dropLost();
    poke();
  }

  /** Stops the laptop if what it is working on isn't wanted any more. */
  async function dropLost() {
    const mine = job;
    if (!mine) return;
    const { rowCount } = await (mine.presentationId
      ? db.query('SELECT 1 FROM presentations WHERE id = $1 AND voice_wanted = $2', [mine.presentationId, mine.voiceId])
      : db.query("SELECT 1 FROM voices WHERE id = $1 AND status = 'making'", [mine.voiceId]));
    if (!rowCount) dropJob((now) => now === mine);
  }

  async function mine(userId) {
    const { rows } = await db.query('SELECT id, status, note, created_at AS "createdAt" FROM voices WHERE user_id = $1 AND status <> \'earlier\'', [userId]);
    const decks = await db.query(
      `SELECT p.id, p.name, p.voice_note AS note, p.voice_id IS NOT NULL AS own, COALESCE(v.status = 'earlier', false) AS earlier,
         p.voice_wanted AS wanted, (SELECT count(*)::int FROM slides s WHERE s.presentation_id = p.id) AS total,
         (SELECT count(*)::int FROM narrations t WHERE t.presentation_id = p.id AND t.voice_id = p.voice_wanted) AS done
       FROM presentations p LEFT JOIN voices v ON v.id = p.voice_id WHERE p.owner_id = $1 AND p.status = 'ready' ORDER BY p.updated_at DESC`, [userId]);
    return {
      laptop: !laptop ? 'offline' : !laptop.canSpeak ? 'old' : free ? 'free' : 'talk',
      voice: rows.find((v) => v.status === 'ready') ?? null,
      draft: rows.find((v) => v.status !== 'ready') ?? null,
      decks: decks.rows.map(({ wanted, done, ...deck }) => ({ ...deck, recording: wanted ? { done, now: job?.presentationId === deck.id } : null })),
    };
  }

  const sample = async (userId, id) => (await db.query('SELECT sample FROM voices WHERE id = $1 AND user_id = $2 AND sample IS NOT NULL', [id, userId])).rows[0]?.sample;

  async function accept(userId) {
    await transaction(db, async (tx) => {
      const { rows } = await tx.query("SELECT id FROM voices WHERE user_id = $1 AND status = 'review' FOR UPDATE", [userId]);
      if (!rows[0]) throw new PublicError(409, 'no_sample', 'There is no new voice to accept.');
      await tx.query("UPDATE voices SET status = 'earlier' WHERE user_id = $1 AND status = 'ready'", [userId]);
      await tx.query("UPDATE voices SET status = 'ready' WHERE id = $1", [rows[0].id]);
      // What was waiting to be recorded gets the new voice.
      await tx.query('UPDATE presentations SET voice_wanted = $2 WHERE owner_id = $1 AND voice_wanted IS NOT NULL', [userId, rows[0].id]);
      await forgetUnused(tx, userId);
    });
    await dropLost();
    poke();
  }

  async function discard(userId) {
    await db.query("DELETE FROM voices WHERE user_id = $1 AND status IN ('making', 'review', 'failed')", [userId]);
    await dropLost();
    poke();
  }

  /** Deletes every recording of this person and everything said with it. */
  async function removeAll(userId) {
    await db.query('DELETE FROM voices WHERE user_id = $1', [userId]);
    await dropLost();
    poke();
  }

  /** Asks for a presentation in its owner's voice. False if there is no such presentation. */
  async function wantOwn(userId, presentationId) {
    const { rows: [voice] } = await db.query("SELECT id FROM voices WHERE user_id = $1 AND status = 'ready'", [userId]);
    if (!voice) throw new PublicError(409, 'no_voice', 'Record your voice first.');
    const { rowCount } = await db.query(
      `UPDATE presentations SET voice_wanted = $3, voice_queued_at = now(), voice_note = NULL
       WHERE id = $1 AND owner_id = $2 AND status = 'ready' AND voice_wanted IS DISTINCT FROM $3 AND voice_id IS DISTINCT FROM $3`, [presentationId, userId, voice.id]);
    await useNarration(presentationId, voice.id); // at once, if it was recorded before
    poke();
    return rowCount > 0 || isOwn(userId, presentationId);
  }

  /** Stops recording a presentation, or if it isn't being recorded, goes back to the voice it was prepared with. */
  async function stopOwn(userId, presentationId) {
    const found = await transaction(db, async (tx) => {
      const { rows } = await tx.query('SELECT voice_wanted FROM presentations WHERE id = $1 AND owner_id = $2 FOR UPDATE', [presentationId, userId]);
      if (!rows[0]) return false;
      await tx.query(rows[0].voice_wanted
        ? 'UPDATE presentations SET voice_wanted = NULL WHERE id = $1'
        : 'UPDATE presentations SET voice_id = NULL, voice_note = NULL WHERE id = $1', [presentationId]);
      await forgetUnused(tx, userId);
      return true;
    });
    await dropLost();
    poke();
    return found;
  }

  const isOwn = async (userId, id) => (await db.query('SELECT 1 FROM presentations WHERE id = $1 AND owner_id = $2', [id, userId])).rowCount > 0;

  /**
   * How a presentation is prepared: { voice, presenter }. The laptop's usual voice is a copy of the owner's,
   * so everybody else gets one that belongs to nobody. Both are undefined for the owner.
   */
  async function toPrepare(presentationId) {
    const { rows: [owner] } = await db.query('SELECT u.email, u.name FROM presentations p JOIN users u ON u.id = p.owner_id WHERE p.id = $1', [presentationId]);
    return !owner || owner.email === config.ownerEmail ? {} : { voice: { id: STOCK_VOICE, name: STOCK_VOICE }, presenter: owner.name || 'the presenter' };
  }

  /** What the laptop needs to answer like a presentation sounds. */
  async function forTalk(presentationId) {
    const { rows } = await db.query('SELECT v.id, v.recording FROM presentations p JOIN voices v ON v.id = p.voice_id WHERE p.id = $1', [presentationId]);
    const own = rows[0] && { id: rows[0].id, recording: rows[0].recording.toString('base64') };
    const { voice, presenter } = await toPrepare(presentationId);
    return { voice: own ?? voice, presenter };
  }

  /** A new presentation speaks in its owner's voice, if they have recorded one. */
  async function useIfAny(userId, presentationId) {
    const { rowCount } = await db.query("SELECT 1 FROM voices WHERE user_id = $1 AND status = 'ready'", [userId]);
    if (rowCount) await wantOwn(userId, presentationId);
  }

  // Finds work that was left over, for example because the laptop was busy.
  const checking = setInterval(poke, retryMs);
  checking.unref();

  return {
    passage, record, mine, sample, accept, discard, removeAll, wantOwn, stopOwn, forTalk, toPrepare, useIfAny,
    /** The laptop is there: `send` passes it a message. */
    connect(send, { canSpeak }) { job = null; laptop = { send, canSpeak }; poke(); },
    disconnect() { laptop = null; job = null; },
    /** A talk goes first. The laptop stops by itself when it opens one. */
    setFree(value) { free = value; if (free) poke(); else job = null; },
    hear(message) {
      queue = queue.then(() => hear(message)).catch((err) => {
        console.error('Could not keep what the laptop recorded:', err.message);
        dropJob();
      });
    },
    close: () => clearInterval(checking),
  };
}
