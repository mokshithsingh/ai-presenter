import { useCallback, useEffect, useState } from 'react';

export class ApiError extends Error {
  constructor(status, body) {
    super(body.message ?? 'Something went wrong. Try again.');
    this.status = status;
    this.code = body.error;
    this.details = body;
  }
}

export async function api(path, { method = 'GET', body } = {}) {
  const isSound = body instanceof ArrayBuffer;
  let res;
  try {
    res = await fetch(`/api${path}`, {
      method,
      headers: body ? { 'Content-Type': isSound ? 'application/octet-stream' : 'application/json' } : {},
      body: isSound ? body : body && JSON.stringify(body),
    });
  } catch {
    throw new ApiError(0, { message: 'Can’t reach Lectern. Check that it is running, then try again.' });
  }
  const answer = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError(res.status, answer);
  return answer;
}

const PIECE = 900_000; // a web server in front may refuse more than 1 MB at once
const TRIES = 4;

/** Sends one file, a piece at a time. `onProgress` gets a number from 0 to 1. */
export async function sendFile(path, file, { onProgress, signal }) {
  const upload = crypto.randomUUID();
  let answer;
  for (let at = 0; at < file.size; at += PIECE) {
    const query = new URLSearchParams({ name: file.name, upload, at, size: file.size });
    for (let left = TRIES; ; left -= 1) {
      signal?.throwIfAborted();
      let res = null;
      try {
        res = await fetch(`/api${path}?${query}`, { method: 'PUT', headers: { 'Content-Type': 'application/octet-stream' }, body: file.slice(at, at + PIECE), signal });
      } catch (err) { if (err.name === 'AbortError') throw err; }
      answer = await res?.json().catch(() => ({}));
      if (res?.ok) break;
      if (res && res.status < 500) throw new ApiError(res.status, answer);
      if (left <= 1) throw new ApiError(0, { message: 'The upload was cut off. Check your connection, then try again.' });
      await new Promise((resolve) => { setTimeout(resolve, 1500); });
    }
    onProgress(Math.min(1, (at + PIECE) / file.size));
  }
  return answer;
}

/**
 * Loads something when the page opens. `every(data)` says after how many milliseconds to look again,
 * or nothing to leave it. What is on the page stays there meanwhile.
 */
export function useLoad(path, every) {
  const [state, setState] = useState({ loading: true });
  const [round, setRound] = useState(0);
  const [again, setAgain] = useState(0);
  useEffect(() => setState({ loading: true }), [path, round]);
  useEffect(() => {
    let current = true;
    api(path).then(
      (data) => current && setState({ data }),
      // Looking again can fail while Lectern restarts. That must not wipe the page.
      (error) => current && setState((s) => (s.data && error.status === 0 ? { data: { ...s.data } } : { error })),
    );
    return () => { current = false; };
  }, [path, round, again]);

  const wait = state.data && every?.(state.data);
  useEffect(() => {
    if (!wait) return undefined;
    const timer = setTimeout(() => setAgain((n) => n + 1), wait);
    return () => clearTimeout(timer);
  }, [state.data, wait]);

  return { ...state, retry: useCallback(() => setRound((r) => r + 1), []), reload: useCallback(() => setAgain((n) => n + 1), []) };
}
