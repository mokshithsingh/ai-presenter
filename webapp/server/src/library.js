import { randomUUID } from 'node:crypto';
import { readFile, readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { transaction } from './db.js';
import { sourcesOf } from './files.js';
import { PublicError } from './security.js';
import { checkNarration } from './voices.js';

const RESCAN_MS = 10_000;
const PREVIEW_BARS = 40;

export const slideImage = (n) => `slides/slide_${String(n).padStart(3, '0')}.png`;
export const slideAudio = (n) => `audio/slide_${String(n).padStart(3, '0')}.wav`;

const readJson = async (file) => JSON.parse(await readFile(file, 'utf8'));
const exists = (file) => stat(file).then((s) => s.isFile(), () => false);
const titleFrom = (folder) => folder.replace(/[-_]+/g, ' ').trim().replace(/^./, (c) => c.toUpperCase());

/** Loudness of a 16-bit mono WAV in a few bars, from 0 to 1, for the preview player. */
export async function wavPeaks(file, bars = PREVIEW_BARS) {
  const buffer = await readFile(file);
  let at = 12;
  while (at + 8 <= buffer.length && buffer.toString('latin1', at, at + 4) !== 'data') {
    at += 8 + buffer.readUInt32LE(at + 4);
  }
  const samples = Math.floor((buffer.length - at - 8) / 2);
  if (samples < bars) return null;
  const size = Math.floor(samples / bars);
  const levels = Array.from({ length: bars }, (_, bar) => {
    let sum = 0;
    for (let i = 0; i < size; i += 1) sum += buffer.readInt16LE(at + 8 + 2 * (bar * size + i)) ** 2;
    return Math.sqrt(sum / size);
  });
  const top = Math.max(...levels) || 1;
  return levels.map((v) => Number((v / top).toFixed(3)));
}

// Decks made with prepare.sh are in prepared/ and are only read. The ones made here have their own folder.
const isOwn = (dir) => dir.startsWith('data/');

/** Knows every presentation, and keeps the database in step with the files that prepare.py writes. */
export function createLibrary({ db, config, files }) {
  const inDeck = (dir, file) => path.join(config.projectDir, dir, file);

  async function readDeck(dir) {
    const manifest = await readJson(inDeck(dir, 'manifest.json'));
    const slides = await readJson(inDeck(dir, 'slides.json'));
    const narration = await readJson(inDeck(dir, 'audio/narration.json')).catch(() => ({}));

    let missing = 0;
    for (const slide of slides) {
      const complete = narration[slide.n]
        && await exists(inDeck(dir, slideImage(slide.n)))
        && await exists(inDeck(dir, slideAudio(slide.n)));
      if (!complete) missing += 1;
    }

    const pages = new Map();
    const chunks = await readFile(inDeck(dir, 'chunks.jsonl'), 'utf8').catch(() => '');
    for (const line of chunks.split('\n')) {
      if (!line.trim()) continue;
      const chunk = JSON.parse(line);
      if (chunk.kind === 'doc') pages.set(chunk.source, Math.max(pages.get(chunk.source) ?? 0, chunk.page ?? 0));
    }

    return {
      slides: slides.map((s) => ({ n: s.n, title: s.title || `Slide ${s.n}`, seconds: narration[s.n]?.seconds ?? 0, captions: narration[s.n]?.captions ?? [] })),
      peaks: missing ? null : await wavPeaks(inDeck(dir, slideAudio(1))).catch(() => null),
      missing,
      pages,
      documents: isOwn(dir) ? null : (manifest.docs ?? []).map((full) => {
        const filename = path.basename(full);
        // prepare.py stores the laptop's full path; only the part below sources/ means anything here.
        const [, below] = full.split('/sources/');
        return { filename, path: below ?? filename, pages: pages.get(filename) || null };
      }),
    };
  }

  /** Changes whenever prepare.py writes a deck again. */
  async function signatureOf(dir) {
    let latest = 0;
    const parts = [];
    for (const file of ['manifest.json', 'slides.json', 'chunks.jsonl', 'audio/narration.json']) {
      const info = await stat(inDeck(dir, file)).catch(() => null);
      parts.push(info ? `${info.size}-${Math.round(info.mtimeMs)}` : 'none');
      latest = Math.max(latest, info?.mtimeMs ?? 0);
    }
    return { signature: parts.join('/'), updatedAt: new Date(latest) };
  }

  /** Writes down what is in a deck's files. `row` is its presentation, or { ownerId, dir } when it is new. */
  async function save(row, { signature, updatedAt }, deck) {
    const { dir } = row;
    const status = deck.missing ? 'attention' : 'ready';
    const note = deck.missing
      ? `${deck.missing} of ${deck.slides.length} slides have no picture or narration yet.` : null;
    await transaction(db, async (tx) => {
      const { rows } = row.id
        ? await tx.query(
          `UPDATE presentations SET status = $2, status_note = $3, signature = $4, updated_at = $5, queued_at = NULL
           WHERE id = $1 RETURNING id, owner_id, name`, [row.id, status, note, signature, updatedAt])
        : await tx.query(
          `INSERT INTO presentations (owner_id, name, status, status_note, signature, updated_at, dir)
           VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id, owner_id, name`,
          [row.ownerId, titleFrom(path.basename(dir)), status, note, signature, updatedAt, dir]);
      const saved = rows[0];
      if (!saved) return; // deleted in the meantime
      await tx.query('DELETE FROM slides WHERE presentation_id = $1', [saved.id]);
      for (const s of deck.slides) {
        await tx.query(
          'INSERT INTO slides (presentation_id, n, title, seconds, peaks, captions) VALUES ($1, $2, $3, $4, $5, $6)',
          [saved.id, s.n, s.title, s.seconds, s.n === 1 && deck.peaks ? JSON.stringify(deck.peaks) : null, JSON.stringify(s.captions)],
        );
      }
      await checkNarration(tx, saved.id);
      if (deck.documents) {
        await tx.query('DELETE FROM documents WHERE presentation_id = $1 AND NOT (path = ANY($2))',
          [saved.id, deck.documents.map((d) => d.path)]);
        for (const d of deck.documents) {
          await tx.query(
            `INSERT INTO documents (presentation_id, filename, path, pages) VALUES ($1, $2, $3, $4)
             ON CONFLICT (presentation_id, path) DO UPDATE SET pages = excluded.pages`,
            [saved.id, d.filename, d.path, d.pages],
          );
        }
      } else { // uploaded documents are known already; what is new is what was read in them
        await tx.query(
          `UPDATE documents SET pages = NULLIF((($2::jsonb)->>filename)::int, 0),
             state = CASE WHEN ($2::jsonb) ? filename THEN 'read' ELSE 'empty' END
           WHERE presentation_id = $1`, [saved.id, JSON.stringify(Object.fromEntries(deck.pages))]);
      }
      await tx.query(
        `INSERT INTO activity (user_id, presentation_id, kind, message, at) SELECT $1, $2, $3, $4, $5
         WHERE NOT EXISTS (SELECT 1 FROM activity WHERE presentation_id = $2 AND kind = $3 AND at = $5)`,
        [saved.owner_id, saved.id, status, status === 'ready' ? `${saved.name} is ready to present.` : `${saved.name} needs attention. ${note}`, updatedAt],
      );
    });
    console.log(`Presentation ${dir}: ${status}`);
  }

  async function scan(ownerId) {
    const { rows } = await db.query(
      'SELECT id, owner_id AS "ownerId", dir, status, signature FROM presentations');
    const known = new Map(rows.map((r) => [r.dir, r]));

    let made = [];
    try {
      const entries = await readdir(path.join(config.projectDir, 'prepared'), { withFileTypes: true });
      made = entries.filter((e) => e.isDirectory()).map((e) => `prepared/${e.name}`);
    } catch (err) {
      console.error(`Could not look for prepared decks: ${err.message}`);
      return;
    }
    // One that is still being prepared changes all the time, and is read when that is done.
    const own = rows.filter((r) => isOwn(r.dir) && r.status === 'ready').map((r) => r.dir);

    const gone = rows.filter((r) => !isOwn(r.dir) && !made.includes(r.dir)).map((r) => r.dir);
    for (const dir of [...made, ...own]) {
      if (!(await exists(inDeck(dir, 'manifest.json')))) {
        if (isOwn(dir)) gone.push(dir);
        continue;
      }
      try {
        const version = await signatureOf(dir);
        if (known.get(dir)?.signature === version.signature) continue;
        await save(known.get(dir) ?? { ownerId, dir }, version, await readDeck(dir));
      } catch (err) {
        // One broken deck, or one that is being written right now, must not hide the others.
        console.error(`Could not read the deck in ${dir}: ${err.message}`);
      }
    }
    if (gone.length) {
      await db.query(
        `UPDATE presentations SET status = 'attention', signature = 'gone', status_note = 'Its files are no longer on this computer.'
         WHERE dir = ANY($1) AND signature <> 'gone'`, [gone]);
    }
  }

  let running = null;
  let lastScan = 0;
  function refresh(ownerId, { force = false } = {}) {
    if (running) return running;
    if (!force && Date.now() - lastScan < RESCAN_MS) return Promise.resolve();
    running = scan(ownerId).finally(() => { running = null; lastScan = Date.now(); });
    return running;
  }

  const LIST = `
    SELECT p.id, p.name, p.status, p.status_note AS "statusNote", p.updated_at AS "updatedAt",
      (SELECT count(*)::int FROM slides s WHERE s.presentation_id = p.id) AS "slideCount",
      (SELECT COALESCE(sum(seconds), 0)::float FROM heard_slides s WHERE s.presentation_id = p.id) AS seconds,
      (SELECT count(*)::int FROM documents d WHERE d.presentation_id = p.id) AS "documentCount",
      (SELECT peaks FROM heard_slides s WHERE s.presentation_id = p.id AND s.n = 1) AS peaks,
      (SELECT seconds FROM heard_slides s WHERE s.presentation_id = p.id AND s.n = 1) AS "firstSeconds",
      p.dir LIKE 'data/%' AS "own", p.voice_wanted IS NOT NULL AS "recordingVoice"
    FROM presentations p WHERE p.owner_id = $1 AND p.status <> 'uploading'`;

  const list = async (userId) => (await db.query(`${LIST} ORDER BY p.updated_at DESC`, [userId])).rows;

  async function get(userId, id) {
    const { rows } = await db.query(`${LIST} AND p.id = $2`, [userId, id]);
    if (!rows[0]) return null;
    const slides = await db.query('SELECT n, title, seconds, captions FROM heard_slides WHERE presentation_id = $1 ORDER BY n', [id]);
    const documents = await db.query('SELECT id, filename, pages, state FROM documents WHERE presentation_id = $1 ORDER BY filename', [id]);
    return { ...rows[0], slides: slides.rows, documents: documents.rows };
  }

  const activity = async (userId) => (await db.query(
    'SELECT id, kind, message, at FROM activity WHERE user_id = $1 ORDER BY at DESC, id DESC LIMIT 8', [userId])).rows;

  /** The latest talk that was started, with the questions people asked. */
  async function lastTalk(userId) {
    const { rows } = await db.query(
      `SELECT t.id, p.name, t.started_at AS "startedAt",
         count(q.id)::int AS questions,
         count(q.id) FILTER (WHERE q.slide <> q.from_slide)::int AS moved,
         percentile_cont(0.5) WITHIN GROUP (ORDER BY q.first_seconds) AS "firstSeconds"
       FROM talks t JOIN presentations p ON p.id = t.presentation_id LEFT JOIN questions q ON q.talk_id = t.id
       WHERE t.user_id = $1 AND t.started_at IS NOT NULL GROUP BY t.id, p.name ORDER BY t.started_at DESC LIMIT 1`, [userId]);
    if (!rows[0]) return null;
    const { id, ...talk } = rows[0];
    const asked = await db.query(
      `SELECT id, question, slide, asker_name AS asker FROM questions WHERE talk_id = $1 ORDER BY id DESC LIMIT 4`, [id]);
    return { ...talk, asked: asked.rows };
  }

  const forTalk = async (userId, id) => (await db.query(
    "SELECT id, dir FROM presentations WHERE id = $1 AND owner_id = $2 AND status = 'ready'", [id, userId])).rows[0];

  /** What a person with a viewer's link needs to follow the talk. */
  async function forViewers(id) {
    const { rows } = await db.query(
      `SELECT p.name, COALESCE(u.name, 'Lectern') AS presenter FROM presentations p JOIN users u ON u.id = p.owner_id WHERE p.id = $1`, [id]);
    const slides = await db.query('SELECT n, title, seconds, captions FROM heard_slides WHERE presentation_id = $1 ORDER BY n', [id]);
    return rows[0] ? { ...rows[0], slides: slides.rows } : null;
  }

  /** Where a slide's picture or sound is, or null if this person has no such slide. No person (null) is a viewer whose link was checked. */
  async function slideFile(userId, id, n, kind) {
    const { rows } = await db.query(
      `SELECT p.dir, s.narration_id FROM presentations p JOIN heard_slides s ON s.presentation_id = p.id
       WHERE p.id = $1 AND ($2::uuid IS NULL OR p.owner_id = $2) AND s.n = $3`, [id, userId, n]);
    if (kind === 'audio' && rows[0]?.narration_id) return { narration: rows[0].narration_id };
    return rows[0] ? { root: path.join(config.projectDir, rows[0].dir), file: kind === 'image' ? slideImage(n) : slideAudio(n) } : null;
  }

  /** A part of a narration in somebody's own voice, or all of it: { size, sound }. */
  async function narrationSound(id, start = 0, end = null) {
    const { rows } = await db.query(
      `SELECT octet_length(audio) AS size, substring(audio FROM $2::int + 1 FOR GREATEST(0, COALESCE($3::int, octet_length(audio)) - $2::int + 1)) AS sound
       FROM narrations WHERE id = $1`, [id, start, end]);
    return rows[0] ?? null;
  }

  async function documentFile(userId, id, documentId) {
    const { rows } = await db.query(
      `SELECT d.path, d.filename, p.dir FROM documents d JOIN presentations p ON p.id = d.presentation_id
       WHERE d.id = $1 AND p.id = $2 AND p.owner_id = $3`, [documentId, id, userId]);
    return rows[0] ? {
      root: path.join(config.projectDir, isOwn(rows[0].dir) ? `${sourcesOf(rows[0].dir)}/documents` : 'sources'),
      file: rows[0].path, filename: rows[0].filename,
    } : null;
  }

  // ---- Making and changing presentations. Each one asks first whether it is this person's. ----

  const nothing = () => new PublicError(404, 'not_found', 'There is nothing here.');

  /** This person's presentation, if it has its own folder and is in one of these states. */
  async function mine(userId, id, states) {
    const { rows } = await db.query('SELECT id, dir, name, status, status_note AS note FROM presentations WHERE id = $1 AND owner_id = $2', [id, userId]);
    if (!rows[0]) throw nothing();
    if (!isOwn(rows[0].dir)) throw new PublicError(409, 'read_only', 'This deck was made with prepare.sh, so Lectern only reads it. Change it there.');
    if (!states.includes(rows[0].status)) throw new PublicError(409, 'preparing', 'Lectern is still working on this presentation. Wait until it is ready.');
    return rows[0];
  }

  async function create(userId, name) {
    const id = randomUUID();
    const dir = `data/users/${userId}/${id}`;
    await files.create(dir);
    await db.query(
      "INSERT INTO presentations (id, owner_id, name, status, dir, updated_at) VALUES ($1, $2, $3, 'uploading', $4, now())", [id, userId, name, dir]);
    return { id };
  }

  /** Saves a piece of an upload. With the last one, the file belongs to the presentation: { filename }. */
  async function addFile(userId, id, kind, name, piece) {
    const { dir } = await mine(userId, id, kind === 'deck' ? ['uploading'] : ['uploading', 'ready', 'attention']);
    const done = await files.receive(dir, kind, name, piece);
    if (!done) return {};
    const { filename } = done;
    if (kind === 'documents') {
      const { rows } = await db.query(
        `INSERT INTO documents (presentation_id, filename, path, state) SELECT id, $2, $2, 'new' FROM presentations WHERE id = $1 RETURNING id`, [id, filename]);
      if (!rows[0]) throw nothing(); // deleted while the file was arriving
    }
    await db.query('UPDATE presentations SET updated_at = now() WHERE id = $1', [id]);
    return { filename };
  }

  /** Puts a presentation in line to be prepared, again if need be. prepare.py skips what is already done. */
  async function queue(userId, id) {
    const { dir } = await mine(userId, id, ['uploading', 'ready', 'attention']);
    if (!(await files.hasDeck(dir))) throw new PublicError(400, 'no_deck', 'Add the slides first.');
    await files.clearParts(dir);
    await db.query(
      "UPDATE presentations SET status = 'preparing', status_note = NULL, queued_at = now(), updated_at = now() WHERE id = $1", [id]);
  }

  async function removeDocument(userId, id, documentId) {
    const { dir } = await mine(userId, id, ['ready', 'attention']);
    const { rows } = await db.query('SELECT path FROM documents WHERE id = $1 AND presentation_id = $2', [documentId, id]);
    if (!rows[0]) throw nothing();
    await files.removeDocument(dir, rows[0].path);
    await db.query('DELETE FROM documents WHERE id = $1', [documentId]);
    await queue(userId, id);
  }

  /** Deletes a presentation with its folder. `stop` is called in between, to stop work on it. */
  async function remove(userId, id, stop) {
    const { dir } = await mine(userId, id, ['uploading', 'preparing', 'ready', 'attention']);
    await db.query("UPDATE presentations SET status = 'attention', status_note = 'It is being deleted.' WHERE id = $1", [id]);
    await stop();
    // The files go first: if that fails, the presentation is still listed and can be deleted again.
    await files.remove(dir);
    await db.query('DELETE FROM presentations WHERE id = $1', [id]);
  }

  const readAgain = async (row) => save(row, await signatureOf(row.dir), await readDeck(row.dir));

  // ---- What the laptop's presenter reports ----

  const preparing = {
    /** The one to prepare next. */
    next: async () => (await db.query(
      `SELECT id, dir, name FROM presentations WHERE status = 'preparing' ORDER BY queued_at LIMIT 1`)).rows[0] ?? null,
    /** Every folder that is still wanted. The laptop throws away its copies of the others. */
    all: async () => (await db.query("SELECT dir FROM presentations WHERE dir LIKE 'data/%'")).rows.map((r) => r.dir),
    find: async (dir) => (await db.query(
      `SELECT id, owner_id AS "ownerId", dir, name, signature = '' AS "isNew" FROM presentations WHERE dir = $1 AND status = 'preparing'`, [dir])).rows[0] ?? null,
    async done(row) {
      try { await readAgain(row); } catch (err) { await preparing.failed(row, `Its files couldn’t be read: ${err.message}`); }
    },
    async failed({ id }, text) {
      const { rows } = await db.query(
        "UPDATE presentations SET status = 'attention', status_note = $2, queued_at = NULL, updated_at = now() WHERE id = $1 AND status = 'preparing' RETURNING owner_id, name", [id, text]);
      if (rows[0]) {
        await db.query("INSERT INTO activity (user_id, presentation_id, kind, message) VALUES ($1, $2, 'attention', $3)",
          [rows[0].owner_id, id, `${rows[0].name} couldn’t be prepared.`]);
      }
    },
  };

  /** Removes uploads that were given up on. */
  async function tidy() {
    const { rows } = await db.query("SELECT id, dir FROM presentations WHERE status = 'uploading' AND updated_at < now() - interval '1 day'");
    for (const { id, dir } of rows) {
      await files.remove(dir);
      await db.query('DELETE FROM presentations WHERE id = $1', [id]);
    }
  }

  return {
    refresh, list, get, activity, lastTalk, forTalk, forViewers, slideFile, narrationSound, documentFile,
    create, addFile, queue, removeDocument, remove, preparing, tidy,
  };
}
