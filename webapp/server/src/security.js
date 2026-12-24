import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

export const randomToken = () => randomBytes(32).toString('base64url');
export const sha256 = (value) => createHash('sha256').update(value).digest('hex');

/** Six digits are easy to guess from a plain hash, so the server's secret is mixed in. */
export const hashCode = (secret, id, code) => createHmac('sha256', secret).update(`${id}:${code}`).digest('hex');

export function sameText(a, b) {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

/** An error whose message is meant for the person using the page. */
export class PublicError extends Error {
  constructor(status, code, message, extra = {}) {
    super(message);
    Object.assign(this, { status, code, extra });
  }
}
