import { createAccounts } from './accounts.js';
import { createApp, readSession, readWatchSession } from './app.js';
import { loadConfig } from './config.js';
import { createPool, migrate, waitForDatabase } from './db.js';
import { createFiles } from './files.js';
import { CALLBACK_PATH, createGoogle } from './google.js';
import { createLibrary } from './library.js';
import { createMailer } from './mailer.js';
import { createTalks } from './talks.js';
import { createVoices } from './voices.js';

async function main() {
  const config = loadConfig();
  const db = createPool(config.databaseUrl);
  await waitForDatabase(db);
  await migrate(db);

  const mailer = createMailer(config);
  const accounts = createAccounts({ db, config, mailer });
  const files = createFiles({ config });
  const library = createLibrary({ db, config, files });
  const ownerId = await accounts.ensureOwner();
  const tidy = () => Promise.all([accounts.tidy(), library.tidy()]).catch((err) => console.error('Tidying failed:', err.message));
  await tidy();
  setInterval(tidy, 3_600_000).unref();
  await library.refresh(ownerId);

  const voices = createVoices({ db, config });
  voices.setFree(true);
  const talks = createTalks({ config, db, accounts, library, voices, readSession: (req) => readSession(config, req), readWatchSession: (req) => readWatchSession(config, req) });
  const app = createApp({ config, db, accounts, mailer, library, files, talks, voices, ownerId, google: createGoogle(config) });
  const server = app.listen(config.port, (err) => {
    if (err) throw err;
    console.log(`Lectern is running at ${config.origin}`);
    console.log(config.google
      ? `Google sign-in is on. Its redirect address must be ${config.origin}${CALLBACK_PATH}`
      : 'Google sign-in is off until its two keys are in .env.');
    if (!config.gmail) console.log(config.isLocal
      ? 'Gmail is not set up, so sign-in codes are printed here instead.'
      : 'Gmail is not set up, so emailed codes are off.');
  });
  talks.attach(server);
  mailer.mode();

  const stop = () => {
    talks.close();
    voices.close();
    server.close(() => db.end().then(() => process.exit(0)));
    server.closeIdleConnections();
    setTimeout(() => process.exit(0), 5000).unref();
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
