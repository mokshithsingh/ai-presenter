import path from 'node:path';
import { parseCookie } from 'cookie';
import express from 'express';
import { rateLimit } from 'express-rate-limit';
import helmet from 'helmet';
import { CODE_MINUTES, RESEND_SECONDS, SESSION_DAYS, WATCH_HOURS } from './accounts.js';
import { isEmail, normaliseEmail } from './config.js';
import { CALLBACK_PATH } from './google.js';
import { PublicError, sameText } from './security.js';
import { presenterKey } from './talks.js';

const MINUTE = 60_000;
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const NAME_LENGTH = 80;
const DECK_NAME_LENGTH = 120;

const cookiePrefix = (config) => (config.isHttps ? '__Host-' : '');

/** The session token a request carries. Also used for live connections, which don't go through Express. */
export const readSession = (config, req) => parseCookie(req.headers.cookie ?? '')[`${cookiePrefix(config)}lectern_session`];
/** The same for somebody who signed in only to watch talks. */
export const readWatchSession = (config, req) => parseCookie(req.headers.cookie ?? '')[`${cookiePrefix(config)}lectern_watch`];

export function createApp({ config, db, accounts, google, mailer, library, files, talks, voices, ownerId }) {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', config.trustProxy);

  app.use(helmet({
    contentSecurityPolicy: {
      useDefaults: false,
      directives: {
        defaultSrc: ["'self'"],
        connectSrc: ["'self'", config.origin.replace(/^http/, 'ws')],
        imgSrc: ["'self'", 'data:'],
        styleSrc: ["'self'"],
        styleSrcAttr: ["'unsafe-inline'"],
        objectSrc: ["'none'"],
        baseUri: ["'none'"],
        formAction: ["'self'"],
        frameAncestors: ["'none'"],
      },
    },
    strictTransportSecurity: config.isHttps,
  }));

  // On https the __Host- prefix stops other sites on the same domain from setting these.
  const prefix = cookiePrefix(config);
  const SESSION = `${prefix}lectern_session`;
  const WATCH = `${prefix}lectern_watch`;
  const CODE = `${prefix}lectern_code`;
  const WATCH_CODE = `${prefix}lectern_watch_code`;
  const GOOGLE = `${prefix}lectern_google`;
  const cookieOptions = { httpOnly: true, sameSite: 'lax', secure: config.isHttps, path: '/' };
  const setCookie = (res, name, value, maxAge) => res.cookie(name, value, { ...cookieOptions, maxAge });
  const dropCookie = (res, name) => res.clearCookie(name, cookieOptions);
  const setWatchSession = (res, token) => setCookie(res, WATCH, token, WATCH_HOURS * 60 * MINUTE);
  const setSession = (res, token) => setCookie(res, SESSION, token, SESSION_DAYS * 24 * 60 * MINUTE);

  // ---- Files going to and from the laptop, which has a key instead of a sign-in ----

  /** A file arrives in pieces of up to 1 MB, because a web server in front may refuse more at once. */
  const rawPiece = express.raw({ type: 'application/octet-stream', limit: '1mb' });
  function readPiece(req) {
    const [from, size] = [req.query.at, req.query.size].map((v) => (/^\d{1,10}$/.test(v) ? Number(v) : NaN));
    const data = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    if (!(size > 0) || !data.length || !(from + data.length <= size)) throw new PublicError(400, 'piece', 'The file is empty, or a part of it is missing.');
    return { upload: UUID.test(req.query.upload) ? req.query.upload : 'x', at: from, size, data };
  }

  const laptopKey = `Bearer ${presenterKey(config)}`;
  const laptop = express.Router();
  laptop.use(async (req, res, next) => {
    if (!sameText(req.headers.authorization ?? '', laptopKey)) throw new PublicError(401, 'key', 'Wrong key.');
    const row = await library.preparing.find(String(req.query.dir ?? ''));
    if (!row) throw new PublicError(404, 'not_found', 'This presentation isn’t being prepared.');
    req.dir = row.dir;
    next();
  });
  laptop.get('/files', async (req, res) => res.json({ sources: await files.sources(req.dir), made: await files.results(req.dir) }));
  laptop.get('/file', async (req, res, next) => {
    const found = (await files.sources(req.dir)).find((f) => f.path === req.query.path);
    if (!found) throw new PublicError(404, 'not_found', 'There is no such file.');
    res.sendFile(found.path, { root: path.join(config.projectDir, req.dir), cacheControl: false, headers: { 'Content-Type': 'application/octet-stream' } }, (err) => err && !res.headersSent && next(err));
  });
  laptop.put('/file', rawPiece, async (req, res) => {
    await files.receiveResult(req.dir, String(req.query.path ?? ''), readPiece(req));
    res.json({ ok: true });
  });
  app.use('/api/presenter', laptop);

  const api = express.Router();
  api.use((req, res, next) => {
    req.cookies = parseCookie(req.headers.cookie ?? '');
    res.set('Cache-Control', 'no-store');
    // Another website must not be able to act with somebody's sign-in.
    if (!['GET', 'HEAD'].includes(req.method) && req.headers.origin !== config.origin) {
      throw new PublicError(403, 'origin', `Open Lectern at ${config.origin} and try again.`);
    }
    next();
  });
  api.use(express.json({ limit: '10kb' }));

  const limit = (minutes, max) => rateLimit({
    windowMs: minutes * MINUTE,
    limit: max,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    handler: (req, res) => res.status(429).json({ error: 'too_many', message: 'Too many tries. Wait a few minutes and try again.' }),
  });

  const requireUser = async (req, res, next) => {
    req.user = await accounts.findUser(req.cookies[SESSION]);
    if (!req.user) throw new PublicError(401, 'signed_out', 'Please sign in.');
    next();
  };

  const readName = (value, longest = NAME_LENGTH) => {
    const name = typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';
    if (name.length > longest) throw new PublicError(400, 'name', `Use a name of up to ${longest} letters.`);
    return name;
  };

  api.get('/health', async (req, res) => {
    await db.query('SELECT 1');
    res.json({ ok: true });
  });

  // ---- Signing in ----

  api.get('/auth/options', async (req, res) => {
    res.json({ google: Boolean(google), email: await mailer.mode() });
  });

  const codeLimit = limit(60, 30);
  const verifyLimit = limit(15, 60);
  // Viewers are often in one room, and so share one address. talks and accounts have limits of their own.
  const viewerCodeLimit = limit(60, 100);
  const viewerVerifyLimit = limit(15, 400);

  async function sendCode(req, res, cookie, options) {
    const email = normaliseEmail(req.body?.email);
    if (!isEmail(email)) throw new PublicError(400, 'email', 'Enter a full email address, like you@example.com.');
    const name = readName(req.body?.name);
    const mode = await mailer.mode();
    if (mode === 'off' || mode === 'failed') {
      throw new PublicError(503, 'email_off', 'Lectern can’t send emails right now.');
    }
    const token = await accounts.requestCode(email, name, options);
    setCookie(res, cookie, token, CODE_MINUTES * MINUTE);
    res.json({ resendSeconds: RESEND_SECONDS });
  }

  async function useCode(req, res, cookie, options) {
    const code = String(req.body?.code ?? '');
    if (!/^\d{6}$/.test(code)) throw new PublicError(400, 'code', 'Enter all 6 digits.');
    const token = await accounts.checkCode(req.cookies[cookie], code, options);
    dropCookie(res, cookie);
    return token;
  }

  api.post('/auth/code', codeLimit, (req, res) => sendCode(req, res, CODE));

  api.post('/auth/verify', verifyLimit, async (req, res) => {
    setSession(res, await useCode(req, res, CODE));
    res.json({ ok: true });
  });

  api.get('/auth/google/start', limit(15, 300), async (req, res) => {
    if (!google) return res.redirect('/login?problem=google_off');
    try {
      const { url, checks } = await google.begin();
      // With a viewer's link, the person signs in only to watch that talk.
      const watch = talks.watched(String(req.query.watch ?? '')) ? req.query.watch : undefined;
      setCookie(res, GOOGLE, JSON.stringify({ ...checks, watch }), 10 * MINUTE);
      res.redirect(url);
    } catch (err) {
      console.error('Google sign-in could not start:', err.message);
      res.redirect('/login?problem=google');
    }
  });

  // The cookie could have been changed in the browser, and `watch` becomes part of an address.
  function readChecks(saved) {
    try {
      const { watch, ...checks } = JSON.parse(saved);
      return { ...checks, watch: /^[\w-]{43}$/.test(watch) ? watch : undefined };
    } catch { return {}; }
  }

  api.get(CALLBACK_PATH.replace('/api', ''), limit(15, 300), async (req, res) => {
    const saved = req.cookies[GOOGLE];
    dropCookie(res, GOOGLE);
    if (!google || !saved) return res.redirect('/login?problem=google');
    const { watch, ...checks } = readChecks(saved);
    const back = watch ? `/watch/${watch}` : '/login';
    if (req.query.error === 'access_denied') return res.redirect(back);
    try {
      const query = req.originalUrl.slice(req.originalUrl.indexOf('?'));
      const person = await google.finish(query, checks);
      if (watch) {
        setWatchSession(res, await accounts.startWatching(person));
        return res.redirect(back);
      }
      setSession(res, await accounts.startSession(person));
      res.redirect('/home');
    } catch (err) {
      const known = err instanceof PublicError;
      if (!known) console.error('Google sign-in failed:', err.message, err.cause?.error ?? err.cause?.message ?? '');
      res.redirect(`${back}?problem=${known ? err.code : 'google'}`);
    }
  });

  api.post('/auth/signout', async (req, res) => {
    await accounts.endSession(req.cookies[SESSION]);
    dropCookie(res, SESSION);
    res.json({ ok: true });
  });

  // ---- Everything below needs a signed-in person ----

  const showUser = ({ name, email }) => ({ name, email });

  api.get('/me', requireUser, (req, res) => res.json(showUser(req.user)));

  api.patch('/me', requireUser, async (req, res) => {
    const name = readName(req.body?.name);
    if (!name) throw new PublicError(400, 'name', 'Enter a name.');
    res.json(showUser(await accounts.rename(req.user.id, name)));
  });

  const withProgress = (deck) => (deck.status === 'preparing' ? { ...deck, progress: talks.progressOf(deck.id) } : deck);

  api.get('/home', requireUser, async (req, res) => {
    await library.refresh(ownerId);
    res.json({
      presentations: (await library.list(req.user.id)).map(withProgress),
      activity: await library.activity(req.user.id),
      lastTalk: await library.lastTalk(req.user.id),
    });
  });

  api.get('/presentations', requireUser, async (req, res) => {
    await library.refresh(ownerId);
    res.json((await library.list(req.user.id)).map(withProgress));
  });

  const missing = () => new PublicError(404, 'not_found', 'There is nothing here.');
  const orMissing = (value) => { if (!value) throw missing(); return value; };
  api.param('id', (req, res, next, id) => next(UUID.test(id) ? undefined : missing()));

  api.get('/presentations/:id', requireUser, async (req, res) => {
    res.json(withProgress(orMissing(await library.get(req.user.id, req.params.id))));
  });

  // ---- Making and changing presentations ----

  // What a talk shows and says must not change while it runs.
  const notInTalk = (req, res, next) => {
    if (talks.isOpen(req.params.id)) throw new PublicError(409, 'in_talk', 'A talk with this presentation is open. End the talk first.');
    next();
  };

  api.post('/presentations', requireUser, limit(60, 60), async (req, res) => {
    const name = readName(req.body?.name, DECK_NAME_LENGTH);
    if (!name) throw new PublicError(400, 'name', 'Give the presentation a name.');
    res.status(201).json(await library.create(req.user.id, name));
  });

  for (const kind of ['deck', 'documents']) {
    api.put(`/presentations/:id/${kind}`, requireUser, rawPiece, async (req, res) => {
      const saved = await library.addFile(req.user.id, req.params.id, kind, req.query.name, readPiece(req));
      res.status(saved.filename ? 201 : 200).json(saved);
    });
  }

  api.post('/presentations/:id/prepare', requireUser, notInTalk, async (req, res) => {
    await library.queue(req.user.id, req.params.id);
    talks.prepareNext();
    res.json({ ok: true });
  });

  api.delete('/presentations/:id', requireUser, notInTalk, async (req, res) => {
    const { id } = req.params;
    await library.remove(req.user.id, id, () => talks.stopJob(id));
    await talks.forget();
    talks.prepareNext();
    res.json({ ok: true });
  });

  api.delete('/presentations/:id/documents/:documentId', requireUser, notInTalk, async (req, res) => {
    const { id, documentId } = req.params;
    if (!UUID.test(documentId)) throw missing();
    await library.removeDocument(req.user.id, id, documentId);
    talks.prepareNext();
    res.json({ ok: true });
  });

  const sendFile = (res, next, { root, file }, headers) => {
    // sendFile answers range requests, which browsers need for sound, and stays inside root.
    res.sendFile(file, { root, headers, cacheControl: false }, (err) => {
      if (err && !res.headersSent) next(err.statusCode === 404 || err.statusCode === 403 ? missing() : err);
    });
  };

  /** The same for sound that is in the database. */
  const sendNarration = async (res, id) => {
    res.set({ ETag: `"${id}"`, 'Cache-Control': 'private, no-cache', 'Accept-Ranges': 'bytes', 'Content-Type': 'audio/flac' });
    if (res.req.fresh) return res.status(304).end();
    const wanted = res.req.headers.range?.match(/^bytes=(\d{1,9})-(\d{0,9})$/);
    const { size, sound } = orMissing(await library.narrationSound(id, ...(wanted ? [Number(wanted[1]), wanted[2] ? Number(wanted[2]) : null] : [])));
    if (!wanted) return res.send(sound);
    const start = Number(wanted[1]);
    if (!sound.length) return res.status(416).set('Content-Range', `bytes */${size}`).end();
    return res.status(206).set('Content-Range', `bytes ${start}-${start + sound.length - 1}/${size}`).send(sound);
  };

  const sendSlide = async (res, next, userId, id, { n, kind }) => {
    if (!/^[1-9]\d{0,3}$/.test(n) || !['image', 'audio'].includes(kind)) throw missing();
    const found = orMissing(await library.slideFile(userId, id, Number(n), kind));
    if (found.narration) return sendNarration(res, found.narration);
    // The browser keeps its copy but asks each time whether it is still right.
    sendFile(res, next, found, { 'Cache-Control': 'private, no-cache' });
  };

  api.get('/presentations/:id/slides/:n/:kind', requireUser, (req, res, next) => sendSlide(res, next, req.user.id, req.params.id, req.params));

  // ---- A person's own voice ----

  api.get('/voice', requireUser, async (req, res) => res.json(await voices.mine(req.user.id)));
  api.get('/voice/passage', requireUser, (req, res) => res.json(voices.passage(req.user.id)));

  api.post('/voice/recording', requireUser, limit(60, 20), express.raw({ type: 'application/octet-stream', limit: '1mb' }), async (req, res) => {
    await voices.record(req.user.id, req.query.passage, req.body);
    res.json({ ok: true });
  });

  api.get('/voice/samples/:id', requireUser, async (req, res) => {
    const sound = orMissing(await voices.sample(req.user.id, req.params.id));
    res.type('audio/flac').send(sound);
  });

  api.post('/voice/accept', requireUser, async (req, res) => {
    await voices.accept(req.user.id);
    res.json({ ok: true });
  });

  api.delete('/voice/draft', requireUser, async (req, res) => {
    await voices.discard(req.user.id);
    res.json({ ok: true });
  });

  api.delete('/voice', requireUser, async (req, res) => {
    if (talks.isHeldBy(req.user.id)) throw new PublicError(409, 'in_talk', 'You have a talk open. End it first.');
    await voices.removeAll(req.user.id);
    res.json({ ok: true });
  });

  api.post('/presentations/:id/voice', requireUser, notInTalk, async (req, res) => {
    orMissing(await voices.wantOwn(req.user.id, req.params.id));
    res.json({ ok: true });
  });

  api.delete('/presentations/:id/voice', requireUser, notInTalk, async (req, res) => {
    orMissing(await voices.stopOwn(req.user.id, req.params.id));
    res.json({ ok: true });
  });

  // ---- People with a viewer's link. They need no account, so the link is checked instead. ----

  async function watching(req) {
    const { presentationId, signedInOnly } = orMissing(talks.watched(req.params.token));
    const person = await accounts.findWatcher(req.cookies[SESSION], req.cookies[WATCH]);
    return { presentationId, person, signedInOnly, mayWatch: !signedInOnly || Boolean(person) };
  }

  api.get('/watch/:token', async (req, res) => {
    const { presentationId, person, signedInOnly, mayWatch } = await watching(req);
    const { slides, ...deck } = orMissing(await library.forViewers(presentationId));
    res.json({ ...deck, slides: mayWatch ? slides : null, signedInOnly, me: person });
  });

  api.get('/watch/:token/slides/:n/:kind', async (req, res, next) => {
    const { presentationId, mayWatch } = await watching(req);
    if (!mayWatch) throw new PublicError(401, 'signed_out', 'Please sign in to watch.');
    await sendSlide(res, next, null, presentationId, req.params);
  });

  // Anybody with the link of a talk that asks for it can prove their address. That makes no account.
  api.post('/watch/:token/code', viewerCodeLimit, async (req, res) => {
    if (!(await watching(req)).signedInOnly) throw missing();
    await sendCode(req, res, WATCH_CODE, { toWatch: true });
  });

  api.post('/watch/:token/verify', viewerVerifyLimit, async (req, res) => {
    orMissing(talks.watched(req.params.token));
    setWatchSession(res, await useCode(req, res, WATCH_CODE, { toWatch: true }));
    res.json({ ok: true });
  });

  api.post('/watch/signout', async (req, res) => {
    await accounts.stopWatching(req.cookies[WATCH]);
    dropCookie(res, WATCH);
    res.json({ ok: true });
  });

  api.get('/presentations/:id/documents/:documentId', requireUser, async (req, res, next) => {
    const { id, documentId } = req.params;
    if (!UUID.test(documentId)) throw missing();
    const found = orMissing(await library.documentFile(req.user.id, id, documentId));
    // Only PDFs open in the browser. Anything else, such as a web page, is downloaded instead.
    if (path.extname(found.filename).toLowerCase() === '.pdf') res.type('application/pdf');
    else res.attachment(found.filename);
    sendFile(res, next, found, { 'Cache-Control': 'private, no-cache' });
  });

  api.use((req, res) => { throw missing(); });
  app.use('/api', api);

  // ---- The React pages ----

  app.use('/assets', express.static(path.join(config.clientDir, 'assets'), { immutable: true, maxAge: '1y', fallthrough: false }));
  app.use(express.static(config.clientDir, { index: false }));
  app.get('/{*page}', (req, res, next) => {
    res.sendFile('index.html', { root: config.clientDir, headers: { 'Cache-Control': 'no-cache' } }, (err) => err && !res.headersSent && next(err));
  });

  app.use((err, req, res, next) => {
    if (res.headersSent) return next(err);
    if (err instanceof PublicError) {
      return res.status(err.status).json({ error: err.code, message: err.message, ...err.extra });
    }
    const status = err.status ?? err.statusCode ?? 500;
    if (status >= 500) console.error(`${req.method} ${req.path} failed:`, err);
    res.status(status).json({ error: 'failed', message: status >= 500 ? 'Something went wrong on the server.' : 'That request didn’t make sense.' });
  });

  return app;
}
