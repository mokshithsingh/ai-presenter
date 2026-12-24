import { randomInt, randomUUID } from 'node:crypto';
import { transaction } from './db.js';
import { PublicError, hashCode, randomToken, sameText, sha256 } from './security.js';

export const CODE_MINUTES = 10;
export const CODE_TRIES = 5;
export const RESEND_SECONDS = 60;
export const CODES_PER_HOUR = 5;
export const SESSION_DAYS = 30;
export const WATCH_HOURS = 24;
const WATCH_CODES_PER_HOUR = 100; // for everybody together: Gmail allows about 500 emails a day

export function createAccounts({ db, config, mailer }) {
  const isInvited = (email) => config.invited.has(email);

  /** The owner's account exists from the start, because the decks already on disk belong to it. */
  async function ensureOwner() {
    const { rows } = await db.query(
      `INSERT INTO users (email) VALUES ($1)
       ON CONFLICT (email) DO UPDATE SET email = excluded.email RETURNING id`,
      [config.ownerEmail],
    );
    return rows[0].id;
  }

  /**
   * Makes a code and returns the token that ties it to this browser. The reply is
   * the same whether or not the address is invited, so nobody can use it to find out.
   * A code to watch a talk goes to any address, because it opens nothing but that.
   */
  async function requestCode(email, name, { toWatch = false } = {}) {
    const id = randomUUID();
    const code = String(randomInt(1_000_000)).padStart(6, '0');
    const browserToken = randomToken();

    await transaction(db, async (tx) => {
      await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [email]);
      const { rows } = await tx.query(
        `SELECT count(*)::int AS made, extract(epoch FROM now() - max(created_at))::float AS since
         FROM login_codes WHERE email = $1 AND created_at > now() - interval '1 hour'`,
        [email],
      );
      const { made, since } = rows[0];
      if (since !== null && since < RESEND_SECONDS) {
        const wait = Math.ceil(RESEND_SECONDS - since);
        throw new PublicError(429, 'wait', `You can ask for a new code in ${wait} seconds.`, { wait });
      }
      if (made >= CODES_PER_HOUR) {
        throw new PublicError(429, 'too_many', 'Too many codes were asked for. Try again in an hour.');
      }
      if (toWatch) {
        const all = await tx.query(`SELECT count(*)::int AS made FROM login_codes WHERE to_watch AND created_at > now() - interval '1 hour'`);
        if (all.rows[0].made >= WATCH_CODES_PER_HOUR) {
          throw new PublicError(429, 'too_many', 'Too many people have asked for a code. Use Google instead, or try again later.');
        }
      }
      await tx.query(
        `INSERT INTO login_codes (id, email, name, code_hash, browser_hash, expires_at, to_watch)
         VALUES ($1, $2, $3, $4, $5, now() + make_interval(mins => $6), $7)`,
        [id, email, name || null, hashCode(config.secret, id, code), sha256(browserToken), CODE_MINUTES, toWatch],
      );
    });

    if (toWatch || isInvited(email)) {
      // Not awaited: waiting would make the reply slower for invited addresses only.
      mailer.sendCode(email, code).catch((err) => console.error(`Could not send a sign-in code: ${err.message}`));
    }
    return browserToken;
  }

  async function checkCode(browserToken, code, { toWatch = false } = {}) {
    // Counting the try and reading the code happen in one statement, so that
    // sending many guesses at once can't get past the limit.
    const { rows } = await db.query(
      `UPDATE login_codes SET attempts = attempts + 1
       WHERE browser_hash = $1 AND used_at IS NULL AND expires_at > now() AND attempts < $2 AND to_watch = $3
       RETURNING id, email, name, code_hash, attempts`,
      [sha256(browserToken ?? ''), CODE_TRIES, toWatch],
    );
    const row = rows[0];
    if (!row) throw new PublicError(400, 'expired', 'That code no longer works. Ask for a new one.');

    const right = sameText(hashCode(config.secret, row.id, code), row.code_hash) && (toWatch || isInvited(row.email));
    if (!right) {
      const left = CODE_TRIES - row.attempts;
      if (left === 0) throw new PublicError(400, 'expired', 'That code didn’t match, and it was the last try. Ask for a new one.');
      throw new PublicError(400, 'wrong', `That code didn’t match. You have ${left} ${left === 1 ? 'try' : 'tries'} left.`, { left });
    }
    const used = await db.query('UPDATE login_codes SET used_at = now() WHERE id = $1 AND used_at IS NULL', [row.id]);
    if (used.rowCount === 0) throw new PublicError(400, 'expired', 'That code was already used. Ask for a new one.');
    const person = { email: row.email, name: row.name };
    return toWatch ? startWatching(person) : startSession(person);
  }

  /** Signs in with an address that has already been proven, by a code or by Google. */
  async function startSession({ email, name, googleSub }) {
    if (!isInvited(email)) {
      throw new PublicError(403, 'not_invited', 'This account isn’t on the invite list.');
    }
    const token = randomToken();
    await transaction(db, async (tx) => {
      const { rows } = await tx.query(
        `INSERT INTO users (email, name, google_sub, last_login_at) VALUES ($1, $2, $3, now())
         ON CONFLICT (email) DO UPDATE SET
           name = COALESCE(users.name, excluded.name),
           google_sub = COALESCE(users.google_sub, excluded.google_sub),
           last_login_at = now()
         RETURNING id, google_sub`,
        [email, name || null, googleSub || null],
      );
      if (googleSub && rows[0].google_sub !== googleSub) {
        throw new PublicError(403, 'google_mismatch', 'This email is already linked to a different Google account.');
      }
      await tx.query(
        `INSERT INTO sessions (token_hash, user_id, expires_at)
         VALUES ($1, $2, now() + make_interval(days => $3))`,
        [sha256(token), rows[0].id, SESSION_DAYS],
      );
    });
    return token;
  }

  async function findUser(token) {
    if (!token) return null;
    const { rows } = await db.query(
      `SELECT u.id, u.email, u.name FROM sessions s JOIN users u ON u.id = s.user_id
       WHERE s.token_hash = $1 AND s.expires_at > now()`,
      [sha256(token)],
    );
    // Taking somebody off the invite list also ends the sessions they already have.
    return rows[0] && isInvited(rows[0].email) ? rows[0] : null;
  }

  /** Remembers a proven address for watching talks. It makes no account. */
  async function startWatching({ email, name }) {
    const token = randomToken();
    await db.query(
      `INSERT INTO viewer_sessions (token_hash, email, name, expires_at) VALUES ($1, $2, $3, now() + make_interval(hours => $4))`,
      [sha256(token), email, name || null, WATCH_HOURS]);
    return token;
  }

  /** Who is watching, from either kind of session: { name, email }, or null if they haven't signed in. */
  async function findWatcher(sessionToken, watchToken) {
    const user = await findUser(sessionToken);
    if (user) return { name: user.name, email: user.email };
    if (!watchToken) return null;
    const { rows } = await db.query('SELECT name, email FROM viewer_sessions WHERE token_hash = $1 AND expires_at > now()', [sha256(watchToken)]);
    return rows[0] ?? null;
  }

  const stopWatching = (token) => db.query('DELETE FROM viewer_sessions WHERE token_hash = $1', [sha256(token ?? '')]);

  const endSession = (token) => db.query('DELETE FROM sessions WHERE token_hash = $1', [sha256(token ?? '')]);

  async function rename(userId, name) {
    const { rows } = await db.query('UPDATE users SET name = $2 WHERE id = $1 RETURNING id, email, name', [userId, name]);
    return rows[0];
  }

  async function tidy() {
    await db.query('DELETE FROM sessions WHERE expires_at < now()');
    await db.query('DELETE FROM viewer_sessions WHERE expires_at < now()');
    await db.query(`DELETE FROM login_codes WHERE created_at < now() - interval '1 day'`);
  }

  return { ensureOwner, requestCode, checkCode, startSession, findUser, endSession, startWatching, findWatcher, stopWatching, rename, tidy };
}
