// Local backend: the whole `api` interface with no server. Photo recognition runs in the browser (ondevice/recogniser.js),
// profiles / finds / stars / quests live in IndexedDB on this phone. Same return shapes, error semantics and validation as
// server/server.mjs, so the screens cannot tell the difference. Only imported in local mode (see app.js).
import { ApiError } from './api.js';
import { init as initRecogniser, recognise as recogniseOnDevice, status as recogniserStatus, suspend as suspendRecogniser } from './ondevice/recogniser.js';
import { setModelStatus, modelStatus, onRetry } from './model-status.js';

const DB_NAME = 'snapsay-local';
const DB_VERSION = 1;
const MAX_PROFILES = 50;
const MAX_IMAGE = 3 * 1024 * 1024;
const PERSIST_KEY = 'snapsay.persistAsked';
const PERSISTED_KEY = 'snapsay.persisted';

// ---- vocab (by relative URL: the build copies data/vocab.json to <app>/data/vocab.json) -------------------------------
let vocabP = null;
function loadVocab() {
  vocabP ??= (async () => {
    const urls = [new URL('../data/vocab.json', import.meta.url).href, new URL('../../data/vocab.json', import.meta.url).href];
    let netFail = false;
    for (const u of urls) {
      let r;
      try { r = await fetch(u); } catch { netFail = true; continue; }
      if (!r.ok) continue;
      try {
        const j = await r.json();
        if (j && Array.isArray(j.words) && j.words.length) return j;
      } catch { /* not json: try the next place */ }
    }
    throw new ApiError(netFail ? 'offline' : 'The word list is missing from this copy of the app.', netFail ? 0 : 404);
  })().catch((e) => { vocabP = null; throw e; });
  return vocabP;
}

let sets = null; // word / lang / colour id sets, built once the vocab is in
async function ids() {
  if (sets) return sets;
  const v = await loadVocab();
  sets = { vocab: v, words: new Set(v.words.map((w) => w.id)), langs: new Set(v.languages.map((l) => l.id)), colours: new Set((v.colours || []).map((c) => c.id)) };
  return sets;
}

// ---- IndexedDB ---------------------------------------------------------------------------------------------------------
// One database, versioned. v1: `profiles` (one record per child, finds inline) and `photos` (one record per profile+word,
// the JPEG as an ArrayBuffer + mime; Blobs are avoided because older Safari mishandles them in IndexedDB).
// To change the schema later: bump DB_VERSION and add an `if (old < 2) { ... }` block below, never edit the v1 block.
function storageError(e) {
  const quota = !!e && (e.name === 'QuotaExceededError' || /quota/i.test(String(e.message || '')));
  const err = new ApiError(quota
    ? "Grown-ups: there is no room left on this phone to save Snap & Say's stickers. Free up some storage and try again."
    : "Grown-ups: Snap & Say can't save on this phone right now. Private browsing or restricted storage can cause this, so try a normal Safari or Chrome tab.", 507);
  err.storage = true;
  err.cause = e;
  return err;
}

let dbP = null;
function openDb() {
  dbP ??= new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') { reject(storageError(null)); return; }
    let req;
    try { req = indexedDB.open(DB_NAME, DB_VERSION); } catch (e) { reject(storageError(e)); return; }
    const timer = setTimeout(() => reject(storageError(new Error('open timed out'))), 10000);
    req.onupgradeneeded = (ev) => {
      const db = req.result;
      const old = ev.oldVersion;
      if (old < 1) {
        db.createObjectStore('profiles', { keyPath: 'id' });
        db.createObjectStore('photos', { keyPath: 'key' }).createIndex('pid', 'pid');
      }
    };
    req.onsuccess = () => {
      clearTimeout(timer);
      const db = req.result;
      db.onversionchange = () => { db.close(); dbP = null; };
      resolve(db);
    };
    req.onerror = () => { clearTimeout(timer); reject(storageError(req.error)); };
  }).catch((e) => { dbP = null; throw e; });
  return dbP;
}

const rq = (req) => new Promise((res, rej) => { req.onsuccess = () => res(req.result); req.onerror = () => rej(req.error); });

// Runs fn({profiles, photos}) in one transaction. fn may only await IndexedDB requests (anything else lets the
// transaction auto-commit). Throwing aborts it, so a failed multi-step change never half-applies.
async function withTx(names, mode, fn) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    let tx;
    try { tx = db.transaction(names, mode); } catch (e) { reject(storageError(e)); return; }
    const stores = Object.fromEntries(names.map((n) => [n, tx.objectStore(n)]));
    let result;
    let failed = null;
    tx.oncomplete = () => resolve(result);
    tx.onabort = () => reject(failed instanceof ApiError ? failed : storageError(failed || tx.error));
    Promise.resolve(fn(stores)).then((r) => { result = r; }, (e) => { failed = e; try { tx.abort(); } catch { /* already finished */ } });
  });
}

// ---- blob: URLs for photos ---------------------------------------------------------------------------------------------
// Created on demand, cached per (profile, word, photo version), revoked when the photo is replaced, the profile is deleted
// or another profile is opened.
const urls = new Map(); // key -> { url, ts }
let urlsPid = null;
const photoKey = (pid, wordId) => `${pid}/${wordId}`;

function setUrl(key, ts, buf, mime) {
  const old = urls.get(key);
  if (old) URL.revokeObjectURL(old.url);
  const url = URL.createObjectURL(new Blob([buf], { type: mime || 'image/jpeg' }));
  urls.set(key, { url, ts });
  return url;
}
function dropUrls(pid) {
  for (const [k, v] of [...urls]) if (!pid || k.startsWith(pid + '/')) { URL.revokeObjectURL(v.url); urls.delete(k); }
}

// Must run inside a transaction that includes `photos`.
async function photoUrl(photos, pid, wordId, f) {
  if (!f.photoTs) return null;
  const key = photoKey(pid, wordId);
  const hit = urls.get(key);
  if (hit && hit.ts === f.photoTs) return hit.url;
  const rec = await rq(photos.get(key));
  return rec ? setUrl(key, f.photoTs, rec.buf, rec.mime) : null;
}
async function findOut(photos, pid, wordId, f) {
  return { count: f.count, firstAt: f.firstAt, lastAt: f.lastAt, stars: { ...f.stars }, photo: await photoUrl(photos, pid, wordId, f) };
}

// ---- validation (mirrors server/server.mjs) ------------------------------------------------------------------------------
const segmenter = typeof Intl !== 'undefined' && Intl.Segmenter ? new Intl.Segmenter('en', { granularity: 'grapheme' }) : null;
const graphemes = (s) => (segmenter ? [...segmenter.segment(s)].length : [...s].length);
const isEmoji = (s) => typeof s === 'string' && graphemes(s) === 1 && /\p{Extended_Pictographic}/u.test(s);
const bad = (m) => new ApiError(m, 400);
const checkName = (n) => {
  if (typeof n !== 'string' || !n.trim() || [...n.trim()].length > 16) throw bad('Name must be 1-16 characters');
  return n.trim();
};
const checkAvatar = (a) => { if (!isEmoji(a)) throw bad('Avatar must be a single emoji'); return a; };
const checkLang = (S, l) => { if (typeof l !== 'string' || !S.langs.has(l)) throw bad('Unknown language'); return l; };
const checkWord = (S, w) => { if (typeof w !== 'string' || !S.words.has(w)) throw bad('Unknown wordId'); return w; };
const isJpeg = (b) => b.length > 4 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff;
const summary = (p) => ({ id: p.id, name: p.name, avatar: p.avatar, lang: p.lang, createdAt: p.createdAt, foundCount: Object.keys(p.finds).length });
const notFound = () => new ApiError('Unknown profile', 404);
const newId = () => Array.from(crypto.getRandomValues(new Uint8Array(6)), (b) => b.toString(16).padStart(2, '0')).join('');

async function readPhoto(blob) {
  if (!blob) return null;
  const buf = await blob.arrayBuffer();
  if (buf.byteLength > MAX_IMAGE) throw new ApiError(`Body too large (max ${MAX_IMAGE} bytes)`, 413);
  if (buf.byteLength && !isJpeg(new Uint8Array(buf))) throw bad('Body must be a JPEG image');
  return buf.byteLength ? buf : null;
}

// ---- persistence request -----------------------------------------------------------------------------------------------
// Asked once, right after the first profile exists, so the browser is less likely to evict the album under storage pressure.
function askPersistOnce() {
  try {
    if (localStorage.getItem(PERSIST_KEY) || !navigator.storage?.persist) return;
    localStorage.setItem(PERSIST_KEY, '1');
    navigator.storage.persist().then((ok) => { try { localStorage.setItem(PERSISTED_KEY, ok ? '1' : '0'); } catch { /* ignore */ } }).catch(() => {});
  } catch { /* ignore */ }
}

// ---- recogniser ----------------------------------------------------------------------------------------------------------
// Out-of-memory in a browser shows up in many wordings: wasm allocation failures, aborted runtime, failed ArrayBuffer/canvas allocs.
const OOM_RE = /out of memory|\boom\b|alloc|memory|aborted|RangeError/i;
const isOom = (e) => OOM_RE.test(String((e && e.message) || e || '')) || (e && e.name === 'RangeError');
const OOM_REASON = 'This phone ran out of memory \u2014 close other tabs and try again.';

// Low-memory events go into the same on-device diagnostics ring buffer as the speech attempts (last 50, localStorage).
async function logLowMemory(where, e) {
  try {
    const { startAttempt } = await import('./diag.js');
    const a = startAttempt({ lang: null, wordId: null, hasApi: false, kind: 'memory' });
    a.ev('out-of-memory', { where, message: String((e && e.message) || e || '') });
    a.end('error');
  } catch { /* diagnostics are best effort */ }
}

function explain(e) {
  const msg = String((e && e.message) || e || '');
  const offline = typeof navigator !== 'undefined' && navigator.onLine === false;
  if (typeof WebAssembly === 'undefined') {
    return { reason: "This browser can't run the picture brain. Try Safari or Chrome on a newer phone.", detail: 'WebAssembly is not available.' };
  }
  if (isOom(e)) return { reason: OOM_REASON, detail: msg };
  if (offline || /failed to fetch|network|load failed|TypeError/i.test(msg) || (e && e.name === 'TypeError')) {
    return { reason: "There's no internet right now, and Snap & Say hasn't saved its picture brain on this phone yet. Connect to Wi-Fi once, then try again.", detail: msg };
  }
  if (/^\d{3} /.test(msg)) return { reason: "The picture brain couldn't be downloaded. Please try again in a moment.", detail: msg };
  return { reason: 'Something went wrong waking the picture brain. Please try again.', detail: msg };
}

let modelP = null;
let lastTick = 0;
export function startModel() {
  if (modelP) return modelP;
  setModelStatus({ state: 'loading', loaded: 0, total: 0, stage: 'start', reason: '', detail: '' });
  const p = (typeof WebAssembly === 'undefined' ? Promise.reject(new Error('no WebAssembly')) : initRecogniser({
    onProgress: ({ loaded, total, stage }) => {
      const now = performance.now();
      if (stage !== 'ready' && now - lastTick < 80 && stage !== 'starting') return;
      lastTick = now;
      if (stage !== 'ready') setModelStatus({ loaded, total, stage });
    },
  })).then(() => { setModelStatus({ state: 'ready', stage: 'ready' }); });
  modelP = p;
  p.catch((e) => { if (modelP === p) modelP = null; if (isOom(e)) logLowMemory('load', e); setModelStatus({ state: 'error', ...explain(e) }); console.warn('[snap-and-say] recogniser failed:', e && e.message); });
  return p;
}
onRetry(() => { modelP = null; startModel(); });

const modelReady = () => (modelStatus().state === 'ready' ? Promise.resolve() : (modelP || startModel()));

// ---- the api ---------------------------------------------------------------------------------------------------------------
export function createLocalApi() {
  const get = async (stores, id) => {
    const p = typeof id === 'string' ? await rq(stores.profiles.get(id)) : null;
    if (!p) throw notFound();
    return p;
  };

  return {
    async health() {
      const S = await ids();
      const st = recogniserStatus();
      return { ok: true, model: st.model || 'Xenova/clip-vit-base-patch32 q4', words: S.vocab.words.length, ready: st.ready, grader: { ready: false, model: null } };
    },
    async vocab() { return (await ids()).vocab; },
    async recognise(blob) {
      try { await modelReady(); } catch (e) { throw new ApiError(explain(e).reason, 503); }
      try {
        const out = await recogniseOnDevice(blob);
        // test/diagnostic hook: what the recogniser last answered (read by the e2e and smoke tests)
        if (window.__snapsay) window.__snapsay.last = { top: out.guesses[0]?.id, confident: out.confident, guesses: out.guesses.slice(0, 3) };
        return out;
      } catch (e) {
        console.warn('[snap-and-say] recognise failed:', e && e.message);
        if (isOom(e)) {
          // The wasm runtime may be left aborted: drop the worker so "Try again" starts from a clean one.
          suspendRecogniser();
          logLowMemory('recognise', e);
          throw new ApiError(OOM_REASON, 503);
        }
        throw new ApiError('Could not read that image', 422);
      }
    },
    async profiles() {
      return withTx(['profiles'], 'readonly', async ({ profiles }) =>
        (await rq(profiles.getAll())).sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0)).map(summary));
    },
    async createProfile(body) {
      const S = await ids();
      body = body && typeof body === 'object' ? body : {};
      const p = { name: checkName(body.name), avatar: checkAvatar(body.avatar), lang: checkLang(S, body.lang) };
      const out = await withTx(['profiles'], 'readwrite', async ({ profiles }) => {
        if ((await rq(profiles.count())) >= MAX_PROFILES) throw new ApiError('Too many profiles', 409);
        const rec = { id: newId(), ...p, createdAt: new Date().toISOString(), finds: {}, quests: { done: 0 } };
        await rq(profiles.add(rec));
        return summary(rec);
      });
      askPersistOnce();
      return out;
    },
    async patchProfile(id, body) {
      const S = await ids();
      body = body && typeof body === 'object' ? body : {};
      const upd = {};
      if ('name' in body) upd.name = checkName(body.name);
      if ('avatar' in body) upd.avatar = checkAvatar(body.avatar);
      if ('lang' in body) upd.lang = checkLang(S, body.lang);
      return withTx(['profiles'], 'readwrite', async (stores) => {
        const p = await get(stores, id);
        Object.assign(p, upd);
        await rq(stores.profiles.put(p));
        return summary(p);
      });
    },
    async deleteProfile(id) {
      await withTx(['profiles', 'photos'], 'readwrite', async (stores) => {
        const p = await get(stores, id);
        await rq(stores.profiles.delete(p.id));
        const keys = await rq(stores.photos.index('pid').getAllKeys(p.id));
        for (const k of keys) await rq(stores.photos.delete(k));
      });
      dropUrls(id);
      if (urlsPid === id) urlsPid = null;
      return { ok: true };
    },
    async getProfile(id) {
      if (urlsPid && urlsPid !== id) dropUrls(urlsPid); // another profile was opened: free the old photos
      const out = await withTx(['profiles', 'photos'], 'readonly', async (stores) => {
        const p = await get(stores, id);
        const finds = {};
        for (const w of Object.keys(p.finds)) finds[w] = await findOut(stores.photos, p.id, w, p.finds[w]);
        return { id: p.id, name: p.name, avatar: p.avatar, lang: p.lang, createdAt: p.createdAt, finds, quests: { done: p.quests.done } };
      });
      urlsPid = id;
      return out;
    },
    // blob is the child's photo (JPEG), optional. keepalive is a fetch concept and does not apply here.
    async saveFind(id, wordId, blob) {
      const S = await ids();
      checkWord(S, wordId);
      const buf = await readPhoto(blob);
      const now = new Date().toISOString();
      let newTs = 0;
      const out = await withTx(['profiles', 'photos'], 'readwrite', async (stores) => {
        const p = await get(stores, id);
        const f = (p.finds[wordId] ??= { count: 0, firstAt: now, lastAt: now, stars: {}, photoTs: null });
        f.count += 1;
        f.lastAt = now;
        if (buf) {
          newTs = Math.max(Date.now(), (f.photoTs || 0) + 1);
          await rq(stores.photos.put({ key: photoKey(p.id, wordId), pid: p.id, wordId, buf, mime: 'image/jpeg', ts: newTs }));
          f.photoTs = newTs;
        }
        await rq(stores.profiles.put(p));
        return buf ? { count: f.count, firstAt: f.firstAt, lastAt: f.lastAt, stars: { ...f.stars }, photo: null } : findOut(stores.photos, p.id, wordId, f);
      });
      if (buf) out.photo = setUrl(photoKey(id, wordId), newTs, buf, 'image/jpeg'); // replaces (and revokes) the old URL
      return out;
    },
    async saveStars(id, body) {
      const S = await ids();
      body = body && typeof body === 'object' ? body : {};
      const wordId = checkWord(S, body.wordId);
      const lang = checkLang(S, body.lang);
      if (!Number.isInteger(body.stars) || body.stars < 0 || body.stars > 3) throw bad('stars must be an integer 0-3');
      const now = new Date().toISOString();
      return withTx(['profiles', 'photos'], 'readwrite', async (stores) => {
        const p = await get(stores, id);
        const isNew = !p.finds[wordId];
        const f = (p.finds[wordId] ??= { count: 0, firstAt: now, lastAt: now, stars: {}, photoTs: null });
        if (isNew) f.count = 1; // stars for a word never saved as a find still counts as found
        f.stars[lang] = Math.max(f.stars[lang] || 0, body.stars);
        await rq(stores.profiles.put(p));
        return findOut(stores.photos, p.id, wordId, f);
      });
    },
    async saveQuest(id, body) {
      const S = await ids();
      body = body && typeof body === 'object' ? body : {};
      if (body.type !== 'word' && body.type !== 'colour') throw bad('type must be "word" or "colour"');
      if (typeof body.target !== 'string' || !(body.type === 'word' ? S.words : S.colours).has(body.target)) throw bad('Unknown target');
      if (typeof body.ok !== 'boolean') throw bad('ok must be a boolean');
      return withTx(['profiles'], 'readwrite', async (stores) => {
        const p = await get(stores, id);
        if (body.ok) { p.quests.done += 1; await rq(stores.profiles.put(p)); }
        return { done: p.quests.done };
      });
    },
    // No grade() and no diag() on purpose: grading is not part of the static build, and callers treat both as optional.
  };
}

// ---- "About this device" ------------------------------------------------------------------------------------------------
export async function aboutInfo() {
  const out = { persisted: null, persistAsked: false, usage: null, quota: null, recogniser: recogniserStatus(), model: modelStatus(), version: null, offlineReady: false, secure: window.isSecureContext };
  try { out.persistAsked = !!localStorage.getItem(PERSIST_KEY); } catch { /* ignore */ }
  try { if (navigator.storage?.persisted) out.persisted = await navigator.storage.persisted(); } catch { /* ignore */ }
  try { if (navigator.storage?.estimate) { const e = await navigator.storage.estimate(); out.usage = e.usage ?? null; out.quota = e.quota ?? null; } } catch { /* ignore */ }
  try { out.offlineReady = !!(navigator.serviceWorker && navigator.serviceWorker.controller); } catch { /* ignore */ }
  try {
    const r = await fetch(new URL('../version.json', import.meta.url), { cache: 'no-cache' });
    if (r.ok) out.version = await r.json();
  } catch { /* not a built copy */ }
  return out;
}
