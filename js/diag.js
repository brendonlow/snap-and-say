// Diagnostics trail for the "Say it!" speech grading: what the phone's recogniser actually did.
// Keeps the last 50 attempts in localStorage and posts each one (fire and forget) to the server's diag log.
// No audio is ever stored or sent; only transcripts, event names and error codes.
import { api } from './api.js';

const KEY = 'snapsay.diag.v1';
const MAX = 50;
const MAX_EVENTS = 80;
const MAX_BYTES = 14000; // the server accepts 16 KB

const clip = (v) => (typeof v === 'string' && v.length > 120 ? v.slice(0, 120) + '…' : v);
const standalone = () => {
  try { return navigator.standalone === true || window.matchMedia('(display-mode: standalone)').matches; } catch { return false; }
};

export function readDiag() {
  try {
    const a = JSON.parse(localStorage.getItem(KEY));
    return Array.isArray(a) ? a : [];
  } catch { return []; }
}

function store(entry) {
  try {
    const all = readDiag();
    all.push(entry);
    localStorage.setItem(KEY, JSON.stringify(all.slice(-MAX)));
  } catch { /* storage full or blocked: diagnostics are best effort */ }
}

function post(entry) {
  try {
    let body = entry;
    while (JSON.stringify(body).length > MAX_BYTES && body.events.length > 4) {
      const ev = body.events.slice();
      ev.splice(Math.floor(ev.length / 2), 1);
      body = { ...body, events: ev };
    }
    const p = api.diag?.(body);
    if (p && typeof p.catch === 'function') p.catch(() => {});
  } catch { /* ignore */ }
}

// One attempt = one tap on the mic (or on the record button). Call ev() as things happen, then end().
export function startAttempt({ lang, wordId, hasApi, kind = 'say' }) {
  const t0 = Date.now();
  const entry = {
    time: new Date(t0).toISOString(), kind, lang, word: wordId, hasApi: !!hasApi,
    activation: navigator.userActivation ? !!navigator.userActivation.isActive : null,
    ua: navigator.userAgent, standalone: standalone(), events: [], stars: null, path: null,
  };
  let done = false;
  return {
    ev(type, data) {
      if (done || entry.events.length >= MAX_EVENTS) return;
      const e = { t: Date.now() - t0, type };
      if (data) for (const [k, v] of Object.entries(data)) e[k] = Array.isArray(v) ? v.map(clip) : clip(v);
      entry.events.push(e);
    },
    // Extra top-level facts about the attempt (local mode: mode, order, recorder summary, playback outcome). No audio.
    set(obj) {
      if (done) return;
      for (const [k, v] of Object.entries(obj || {})) entry[k] = v;
    },
    // path: graded | silent | no-grader | denied | error | abandoned | recorded | conflict | dictation
    end(path, stars = null) {
      if (done) return;
      done = true;
      entry.path = path;
      entry.stars = stars;
      entry.ms = Date.now() - t0;
      store(entry);
      post(entry);
    },
    get open() { return !done; },
  };
}
