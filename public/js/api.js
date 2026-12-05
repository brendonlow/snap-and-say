// Thin client for the Snap & Say HTTP API (see the shared contract).
export class ApiError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

async function call(path, opts) {
  let res;
  try {
    res = await fetch(path, opts);
  } catch {
    throw new ApiError('offline', 0);
  }
  let body = null;
  try { body = await res.json(); } catch { /* not json */ }
  if (!res.ok) throw new ApiError((body && body.error) || 'Something went wrong.', res.status);
  return body;
}

const json = (method, body) => ({
  method,
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(body),
});

const real = {
  health: () => call('/api/health'),
  vocab: () => call('/api/vocab'),
  recognise: (blob) => call('/api/recognise', { method: 'POST', headers: { 'Content-Type': 'image/jpeg' }, body: blob }),
  profiles: () => call('/api/profiles'),
  createProfile: (p) => call('/api/profiles', json('POST', p)),
  patchProfile: (id, p) => call('/api/profiles/' + encodeURIComponent(id), json('PATCH', p)),
  deleteProfile: (id) => call('/api/profiles/' + encodeURIComponent(id), { method: 'DELETE' }),
  getProfile: (id) => call('/api/profiles/' + encodeURIComponent(id)),
  saveFind: (id, wordId, blob, keepalive = false) => call(`/api/profiles/${encodeURIComponent(id)}/finds/${encodeURIComponent(wordId)}`,
    blob ? { method: 'POST', headers: { 'Content-Type': 'image/jpeg' }, body: blob, keepalive } : { method: 'POST', keepalive }),
  saveStars: (id, body) => call(`/api/profiles/${encodeURIComponent(id)}/stars`, json('POST', body)),
  saveQuest: (id, body) => call(`/api/profiles/${encodeURIComponent(id)}/quests`, json('POST', body)),
  // Pronunciation grading on the Mac: body is a 16 kHz mono PCM16 WAV. Optional like diag (callers use api.grade?.()).
  grade: (langId, wordId, wav) => call(`/api/grade?lang=${encodeURIComponent(langId)}&wordId=${encodeURIComponent(wordId)}`, { method: 'POST', headers: { 'Content-Type': 'audio/wav' }, body: wav }),
  // Speech diagnostics (fire and forget). Optional: callers use api.diag?.(entry), so a backend without it is fine.
  diag: (entry) => call('/api/diag', { ...json('POST', entry), keepalive: true }),
};

// `api` is a live binding: ?mock=1 swaps in the in-memory implementation, backend 'local' the on-device one (local-api.js).
// `mode` says which backend is active: 'server' (the Mac, the default and what ?mock=1 pretends to be) or 'local' (static site, no server).
export let api = real;
export let mode = 'server';
export const isLocal = () => mode === 'local';
export function useApi(impl, backend = 'server') { api = impl; mode = backend; }
