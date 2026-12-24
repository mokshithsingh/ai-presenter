import { readdir, readFile } from 'node:fs/promises';
import pg from 'pg';

const MIGRATIONS = new URL('../migrations/', import.meta.url);
const MIGRATION_LOCK = 72160001;

export function createPool(connectionString) {
  const pool = new pg.Pool({ connectionString, max: 10 });
  // Without this, a dropped idle connection would stop the whole server.
  pool.on('error', (err) => console.error('Database connection lost:', err.message));
  return pool;
}

export async function transaction(pool, work) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await work(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/** Runs each new file in migrations/ once, in name order. */
export async function migrate(pool) {
  await transaction(pool, async (db) => {
    await db.query('SELECT pg_advisory_xact_lock($1)', [MIGRATION_LOCK]);
    await db.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
      name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())`);
    const { rows } = await db.query('SELECT name FROM schema_migrations');
    const done = new Set(rows.map((r) => r.name));
    const files = (await readdir(MIGRATIONS)).filter((f) => f.endsWith('.sql')).sort();
    for (const name of files) {
      if (done.has(name)) continue;
      await db.query(await readFile(new URL(name, MIGRATIONS), 'utf8'));
      await db.query('INSERT INTO schema_migrations (name) VALUES ($1)', [name]);
      console.log(`Database updated: ${name}`);
    }
  });
}

export async function waitForDatabase(pool, seconds = 30) {
  for (let left = seconds; ; left -= 1) {
    try {
      await pool.query('SELECT 1');
      return;
    } catch (err) {
      if (left <= 0) throw new Error(`Could not reach the database: ${err.message}`);
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
  }
}
