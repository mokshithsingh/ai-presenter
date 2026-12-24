// Everything the server reads from its settings file (.env), checked once at start.

export function normaliseEmail(value) {
  return String(value ?? '').trim().toLowerCase();
}

export function isEmail(value) {
  return value.length <= 254 && /^[^\s@<>,;"]+@[^\s@<>,;"]+\.[^\s@<>,;"]+$/.test(value);
}

export function loadConfig(env = process.env) {
  const problems = [];
  const need = (key) => {
    const value = (env[key] ?? '').trim();
    if (!value) problems.push(`${key} is empty`);
    return value;
  };

  const databaseUrl = need('DATABASE_URL');
  const secret = need('APP_SECRET');
  if (secret && secret.length < 32) problems.push('APP_SECRET must be at least 32 characters');

  const ownerEmail = normaliseEmail(need('OWNER_EMAIL'));
  if (ownerEmail && !isEmail(ownerEmail)) problems.push('OWNER_EMAIL is not an email address');

  let publicUrl;
  try {
    publicUrl = new URL(need('PUBLIC_URL') || 'http://localhost');
  } catch {
    problems.push('PUBLIC_URL is not a web address');
    publicUrl = new URL('http://localhost');
  }
  const isLocal = ['localhost', '127.0.0.1'].includes(publicUrl.hostname);
  if (publicUrl.protocol !== 'https:' && !isLocal) {
    problems.push('PUBLIC_URL must start with https:// unless it is localhost');
  }

  const invited = new Set([ownerEmail]);
  for (const entry of (env.INVITED_EMAILS ?? '').split(/[,\s]+/)) {
    const email = normaliseEmail(entry);
    if (!email) continue;
    if (isEmail(email)) invited.add(email);
    else problems.push(`INVITED_EMAILS has something that is not an email address: ${entry}`);
  }

  const pair = (a, b) => {
    const x = (env[a] ?? '').trim();
    const y = (env[b] ?? '').trim();
    if (Boolean(x) !== Boolean(y)) problems.push(`${a} and ${b} must be filled in together`);
    return x && y ? [x, y] : null;
  };
  const google = pair('GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET');
  const gmail = pair('GMAIL_ADDRESS', 'GMAIL_APP_PASSWORD');

  if (problems.length) {
    throw new Error(`Please fix the settings file (.env):\n  - ${problems.join('\n  - ')}`);
  }

  return {
    port: Number(env.PORT) || 3000,
    databaseUrl,
    secret,
    ownerEmail,
    invited,
    origin: publicUrl.origin,
    isHttps: publicUrl.protocol === 'https:',
    isLocal,
    // How many proxies stand in front of the server. Needed for the per-visitor limits.
    trustProxy: Number(env.TRUST_PROXY) || 0,
    google: google && { clientId: google[0], clientSecret: google[1], issuer: 'https://accounts.google.com' },
    // Google shows app passwords in groups of four, so spaces are dropped.
    gmail: gmail && { address: gmail[0], password: gmail[1].replace(/\s+/g, '') },
    // Shown by the presenter on the laptop. Empty means it is made from APP_SECRET.
    presenterKey: (env.PRESENTER_KEY ?? '').trim(),
    // The folder that prepared/, sources/ and data/users/ are in.
    projectDir: env.PROJECT_DIR || '/project',
    clientDir: env.CLIENT_DIR || new URL('../../client/dist', import.meta.url).pathname,
  };
}
