// The folders that presentations live in. Only this file writes to them.
//
//   data/users/<user id>/<presentation id>/
//     sources/deck/        the uploaded slides
//     sources/documents/   the uploaded documents
//     slides/ audio/ slides.json manifest.json chunks.jsonl   made by prepare.py on the laptop, which sends them
import { link, mkdir, open, readdir, rename, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { PublicError } from './security.js';

const MB = 1024 * 1024;
export const MAX_FILE_MB = 250;
export const MAX_DOCUMENTS = 50;
const MAX_NAME_BYTES = 150;

// What prepare.py can read (presenter/render.py and presenter/docs.py).
const DECK_TYPES = ['.pdf', '.pptx', '.ppt', '.odp', '.key'];
const DOCUMENT_TYPES = ['.pdf', '.docx', '.pptx', '.xlsx', '.xls', '.csv', '.tsv', '.json', '.jsonl', '.xml', '.yaml', '.yml',
  '.html', '.htm', '.epub', '.ipynb', '.md', '.markdown', '.txt', '.rst', '.text', '.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp',
  '.tif', '.tiff', '.doc', '.odt', '.rtf', '.ppt', '.odp', '.ods'];
const ZIPPED = ['.pptx', '.docx', '.xlsx', '.odp', '.odt', '.ods', '.key', '.epub'];

export const sourcesOf = (dir) => `${dir}/sources`;
// What the web pages need of a prepared deck. The search index and the scripts stay on the laptop.
const RESULT = /^(slides\/slide_\d{3,4}\.png|audio\/slide_\d{3,4}\.wav|audio\/narration\.json|slides\.json|chunks\.jsonl|manifest\.json)$/;
const FOLDERS = { deck: 'deck', documents: 'documents' };

const typeOf = (name) => path.extname(name).toLowerCase();

/** A file name that is safe on disk: no folders, no control characters, not hidden, not too long. */
export function cleanName(value) {
  const base = String(value ?? '').normalize('NFC').split(/[/\\]/).pop().replace(/[\p{C}]/gu, '').replace(/^[.~\s]+/, '').trim();
  const ext = path.extname(base);
  let stem = base.slice(0, base.length - ext.length);
  while (Buffer.byteLength(stem + ext) > MAX_NAME_BYTES && stem) stem = [...stem].slice(0, -1).join('');
  return stem ? stem + ext : '';
}

/** Moves a file to `name` in a folder, or to "name (2)" and so on if that is taken. Returns the name it got. */
async function place(file, folder, name) {
  const ext = path.extname(name);
  const stem = name.slice(0, name.length - ext.length);
  for (let n = 1; ; n += 1) {
    const free = n === 1 ? name : `${stem} (${n})${ext}`;
    try {
      await link(file, path.join(folder, free)); // unlike rename, this never replaces a file
      await rm(file);
      return free;
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
    }
  }
}

async function looksRight(file, name) {
  const handle = await open(file);
  try {
    const { buffer, bytesRead } = await handle.read(Buffer.alloc(1024), 0, 1024, 0);
    const start = buffer.toString('latin1', 0, bytesRead);
    if (typeOf(name) === '.pdf') return start.includes('%PDF');
    if (ZIPPED.includes(typeOf(name))) return start.startsWith('PK');
    return bytesRead > 0;
  } finally { await handle.close(); }
}

export function createFiles({ config }) {
  const at = (...parts) => path.join(config.projectDir, ...parts);

  /** Folders are only ever changed or removed below data/users, whatever the database says. */
  function own(dir) {
    if (!/^data\/users\/[0-9a-f-]{36}\/[0-9a-f-]{36}$/.test(dir)) throw new Error(`Not a presentation's own folder: ${dir}`);
    return at(dir);
  }

  async function create(dir) {
    const folder = own(dir);
    try {
      for (const kind of Object.values(FOLDERS)) await mkdir(path.join(folder, 'sources', kind), { recursive: true, mode: 0o700 });
    } catch (err) {
      if (!['EACCES', 'EROFS', 'ENOENT', 'EPERM'].includes(err.code)) throw err;
      console.error(`Lectern can't write to data/users: ${err.message}. The README says how to fix it.`);
      throw new PublicError(500, 'no_folder', 'Lectern can’t write to its data/users folder. The README says how to fix that.');
    }
  }

  /**
   * Writes a piece of a file into `part`. True once it is whole. Pieces come in order, but one can come
   * twice when the answer to the first try was lost.
   */
  async function writePiece(part, { at: from, size, data }) {
    const have = from ? await stat(part).then((s) => s.size, () => -1) : 0;
    if (from > have) throw new PublicError(409, 'piece_missing', 'A part of the upload got lost. Try again.');
    const handle = await open(part, from ? 'r+' : 'w', 0o600);
    try { await handle.write(data, 0, data.length, from); } finally { await handle.close(); }
    return from + data.length === size;
  }

  /** Saves a piece of an upload: { upload, at, size, data }. Returns { filename } with the last one, and null before. */
  async function receive(dir, kind, rawName, piece) {
    const filename = cleanName(rawName);
    const types = kind === 'deck' ? DECK_TYPES : DOCUMENT_TYPES;
    if (!filename || !types.includes(typeOf(filename))) {
      throw new PublicError(415, 'file_type', kind === 'deck'
        ? 'The slides must be a PDF or a PowerPoint file.' : `Lectern can’t read ${path.extname(filename) || 'this kind of'} files.`);
    }
    if (piece.size > MAX_FILE_MB * MB) throw new PublicError(413, 'too_big', `${filename} is larger than ${MAX_FILE_MB} MB.`);
    const folder = path.join(own(dir), 'sources', FOLDERS[kind]);
    if (kind === 'documents' && (await readdir(folder)).length >= MAX_DOCUMENTS) {
      throw new PublicError(400, 'too_many_files', `A presentation can have up to ${MAX_DOCUMENTS} documents.`);
    }
    const part = path.join(own(dir), 'sources', `.${piece.upload}.part`);
    try {
      if (!(await writePiece(part, piece))) return null;
      if (!(await looksRight(part, filename))) {
        throw new PublicError(415, 'file_broken', `${filename} is damaged, or it isn’t really a ${typeOf(filename).slice(1).toUpperCase()} file.`);
      }
      if (kind === 'deck') { // there is only ever one
        for (const old of await readdir(folder)) await rm(path.join(folder, old), { recursive: true });
      }
      return { filename: await place(part, folder, filename) };
    } catch (err) {
      await rm(part, { force: true });
      if (err.code === 'ENOSPC') throw new PublicError(507, 'disk_full', 'The disk is full.');
      throw err;
    }
  }

  /** What was uploaded for a presentation, for the laptop: [{ path, size, changed }]. */
  async function sources(dir) {
    const list = [];
    for (const kind of Object.values(FOLDERS)) {
      for (const name of await readdir(path.join(own(dir), 'sources', kind))) {
        const info = await stat(path.join(own(dir), 'sources', kind, name));
        list.push({ path: `sources/${kind}/${name}`, size: info.size, changed: Math.floor(info.mtimeMs / 1000) });
      }
    }
    return list;
  }

  /** What the laptop has sent back so far: { path: size }. */
  async function results(dir) {
    const sizes = {};
    for (const folder of ['.', 'slides', 'audio']) {
      for (const name of await readdir(path.join(own(dir), folder)).catch(() => [])) {
        const file = path.join(folder, name);
        if (RESULT.test(file)) sizes[file] = (await stat(path.join(own(dir), file))).size;
      }
    }
    return sizes;
  }

  /** Saves a piece of something that the laptop prepared. */
  async function receiveResult(dir, name, piece) {
    if (!RESULT.test(name)) throw new PublicError(400, 'file_type', 'That is not a file of a presentation.');
    if (piece.size > MAX_FILE_MB * MB) throw new PublicError(413, 'too_big', 'That file is too large.');
    const file = path.join(own(dir), name);
    await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    if (await writePiece(`${file}.part`, piece)) await rename(`${file}.part`, file);
  }

  /** Removes pieces of uploads that were given up on. */
  async function clearParts(dir) {
    const folder = path.join(own(dir), 'sources');
    for (const name of await readdir(folder)) if (name.endsWith('.part')) await rm(path.join(folder, name), { force: true });
  }

  const hasDeck = async (dir) => (await readdir(path.join(own(dir), 'sources/deck')).catch(() => [])).length > 0;
  const remove = (dir) => rm(own(dir), { recursive: true, force: true });
  const removeDocument = (dir, name) => rm(path.join(own(dir), 'sources/documents', path.basename(name)), { force: true });

  return { create, receive, sources, results, receiveResult, clearParts, hasDeck, remove, removeDocument };
}
