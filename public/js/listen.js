// Local ("phone only") mode: the phone browser's own speech recogniser, and the "turn" that combines it with the recorder.
//
// listen()    wraps SpeechRecognition / webkitSpeechRecognition. start() happens synchronously in the caller, so call it from a tap.
// startTurn() runs one "say it" turn in one of three capture modes, all started synchronously inside the same tap:
//   both            the recogniser AND the recorder at once. The recogniser decides when the turn ends; the recorder is only
//                   stopped after it, so the microphone is never cut while recognition is still running.
//   recognise-only  the recogniser alone (stars, no playback)
//   record-only     the recorder alone (playback, no stars)
// For `both`, order 'rec-first' starts the recogniser first, 'mic-first' starts the recorder (getUserMedia) first.
//
// The mode a phone can do is learned on the device and remembered in localStorage (snapsay.sayMode). Nothing is uploaded.
import { cancelSpeech } from './speech.js';
import { record, recorderSupported } from './recorder.js';

export const MODES = ['both', 'recognise-only', 'record-only'];
export const ORDERS = ['rec-first', 'mic-first'];

const recogniserCtor = () => window.SpeechRecognition || window.webkitSpeechRecognition || null;
export const listenSupported = () => !!recogniserCtor();

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- the recogniser ----
let currentListen = null;
const dropOnHide = () => { if (document.hidden && currentListen) currentListen.cancel('hidden'); };
document.addEventListener('visibilitychange', dropOnHide);
addEventListener('pagehide', () => currentListen?.cancel('hidden'));

// Start listening. Resolves (never rejects) to { ok, alts, final, last, heard, error, why, events, ms }:
//   ok     = at least one non-empty transcript came back (interim ones count)
//   alts   = every distinct transcript seen, interim and final, every alternative (diagnostics only)
//   final  = the alternatives of the FINAL result, or null if none arrived;  last = the alternatives of the LAST result seen
//            (score.js gradeSpeech grades `final` if there is one, else only `last`: earlier interim guesses never count)
//   heard  = the best single line to show (the final one if there was one)
//   error  = the recogniser's error code (or 'no-api' / 'start-failed'), if any
//   why    = what ended the turn: final | quiet | max | error | end | stop | cancel | hidden
// Settles on: a final result; 1.2 s with no new result after the first one; 6 s in total; an error; or the recogniser ending.
export function listen({ lang, maxMs = 6000, quietMs = 1200, onEvent } = {}) {
  const t0 = performance.now();
  const events = [];
  let settle;
  const done = new Promise((res) => { settle = res; });
  const ev = (type, data) => {
    const e = { t: Math.round(performance.now() - t0), type, ...(data || {}) };
    events.push(e);
    try { onEvent?.(e); } catch { /* ignore */ }
  };
  const Ctor = recogniserCtor();
  if (!Ctor) {
    settle({ ok: false, alts: [], heard: '', error: 'no-api', why: 'error', events, ms: 0 });
    return { done, stop() {}, cancel() {} };
  }
  cancelSpeech(); // never listen while the phone is talking (iOS), and cancel synchronously
  let rec = null;
  let finished = false;
  let error = null;
  let heard = '';
  let finalHeard = '';
  const alts = [];
  let finalAlts = null;
  let lastAlts = [];
  let quietTimer = 0;
  let maxTimer = 0;
  const ctrl = { done, stop: (why = 'stop') => finish(why), cancel: (why = 'cancel') => finish(why) };

  function finish(why) {
    if (finished) return;
    finished = true;
    clearTimeout(quietTimer);
    clearTimeout(maxTimer);
    if (currentListen === ctrl) currentListen = null;
    try { rec?.abort(); } catch { /* ignore */ }
    const ms = Math.round(performance.now() - t0);
    settle({ ok: alts.length > 0, alts, final: finalAlts, last: lastAlts, heard: finalHeard || heard, error: why === 'cancel' || why === 'hidden' ? error || why : error, why, events, ms });
  }

  try {
    rec = new Ctor();
    rec.lang = lang;
    rec.interimResults = true;
    rec.maxAlternatives = 5;
    rec.continuous = false;
    for (const name of ['start', 'audiostart', 'soundstart', 'speechstart', 'speechend', 'soundend', 'audioend', 'nomatch']) {
      rec.addEventListener(name, () => { if (!finished) ev(name); });
    }
    rec.addEventListener('result', (e) => {
      if (finished) return;
      let final = false;
      for (let i = 0; i < e.results.length; i++) {
        const r = e.results[i];
        if (r.isFinal) final = true;
        for (let j = 0; j < r.length; j++) {
          const tx = String(r[j].transcript || '').trim();
          if (tx && !alts.includes(tx)) alts.push(tx);
        }
      }
      const last = e.results[e.results.length - 1];
      if (last) {
        const here = [];
        for (let j = 0; j < last.length; j++) { const tx = String(last[j].transcript || '').trim(); if (tx && !here.includes(tx)) here.push(tx); }
        if (here.length) { lastAlts = here; if (last.isFinal) finalAlts = here; }
      }
      const top = last && last[0] ? String(last[0].transcript || '').trim() : '';
      if (top) { heard = top; if (final) finalHeard = top; }
      ev('result', { final, text: top, n: alts.length });
      if (final) finish('final');
      else {
        clearTimeout(quietTimer);
        quietTimer = setTimeout(() => finish('quiet'), quietMs);
      }
    });
    rec.addEventListener('error', (e) => {
      if (finished) return;
      const code = String(e.error || 'error');
      ev('error', { code });
      if (code === 'aborted') return;
      error = code;
      finish('error');
    });
    rec.addEventListener('end', () => {
      if (finished) return;
      ev('end');
      finish('end');
    });
    currentListen?.cancel('replaced');
    currentListen = ctrl;
    maxTimer = setTimeout(() => finish('max'), maxMs);
    ev('start-call');
    rec.start(); // synchronous, inside the tap
  } catch (e) {
    error = 'start-failed';
    ev('error', { code: 'start-failed', name: String(e && e.name || e) });
    finish('error');
  }
  return ctrl;
}

// ---- one turn ----
// Returns { done, stop(), cancel() }. done resolves (never rejects) to
//   { mode, order, L, R, ms }  where L = listen() result or null, R = record() result or null
// Call synchronously from a tap.
export function startTurn({ mode, order = 'rec-first', lang, onLevel, onEvent }) {
  const t0 = performance.now();
  let lctl = null;
  let rctl = null;
  let userStop = false;
  // In `both` the recorder must not endpoint itself: only the recogniser decides when the microphone stops.
  const startL = () => { lctl = listen({ lang, onEvent }); };
  const startR = (hold) => { rctl = record(hold ? { onLevel, maxMs: 8000, hold: true } : { onLevel }); };
  if (mode === 'both') {
    if (order === 'mic-first') { startR(true); startL(); } else { startL(); startR(true); }
  } else if (mode === 'recognise-only') startL();
  else startR(false);

  const finishTurn = (L, R) => ({ mode, order, L, R, ms: Math.round(performance.now() - t0) });
  let done;
  if (mode === 'record-only') done = rctl.done.then((R) => finishTurn(null, R));
  else if (mode === 'recognise-only') done = lctl.done.then((L) => finishTurn(L, null));
  else {
    done = lctl.done.then(async (L) => {
      // The recogniser is finished: now (and only now) let the microphone go. If it heard nothing, the child may still be
      // mid-word (a failed recogniser can stop at once), so let the recorder find the end of speech itself.
      if (L.ok || userStop || L.why === 'hidden' || L.why === 'cancel') rctl.stop('stopped'); else rctl.release();
      const R = await Promise.race([rctl.done, sleep(9000).then(() => { rctl.cancel(); return { error: 'timeout' }; })]);
      return finishTurn(L, R);
    });
  }
  return {
    done,
    stop: () => { userStop = true; if (lctl) lctl.stop('stop'); else rctl?.stop(); },
    cancel: () => { lctl?.cancel(); rctl?.cancel(); },
  };
}

// ---- which mode this phone can do (remembered on the device) ----
const KEY = 'snapsay.sayMode';
// Learned state kept for this page load only (not remembered): a Dictation problem or a conflict retry in progress.
export const sayState = { mode: null, probe: false };

export function readMode() {
  try {
    const m = JSON.parse(localStorage.getItem(KEY));
    if (!m || !MODES.includes(m.mode)) return null;
    if (m.until && Date.now() > m.until) return null; // record-only expires so the phone is re-probed later
    return m;
  } catch { return null; }
}
export function rememberMode(mode, order = null, { days = 0 } = {}) {
  try {
    localStorage.setItem(KEY, JSON.stringify({ mode, order: mode === 'both' ? order || 'rec-first' : null, at: new Date().toISOString(), until: days ? Date.now() + days * 86400000 : null }));
  } catch { /* ignore */ }
}
export function forgetMode() {
  try { localStorage.removeItem(KEY); } catch { /* ignore */ }
  sayState.mode = null;
  sayState.probe = false;
}

// ---- languages this phone cannot recognise (kept per language, never touches snapsay.sayMode) ----
// Apple WebKit (iPhone, iPad, Safari and Home Screen apps; every iOS browser) has no Nepali speech recognition, so ne-NP is treated as
// unsupported from the first try. Anywhere else it is learned: when the recogniser answers `language-not-supported` for a language,
// that language is remembered as unsupported (snapsay.noRecog.<bcp47>). Either way the child gets the record -> hear-yourself turn.
const NORECOG = 'snapsay.noRecog.';
const APPLE_NO_RECOG = new Set(['ne-NP']);
export const isAppleWebKit = () => {
  const nav = typeof navigator === 'undefined' ? {} : navigator;
  // iPadOS Safari announces itself as a Mac by default, so a Mac with a touch screen counts as an iPad
  return /iPhone|iPad|iPod/.test(nav.userAgent || '') || (nav.platform === 'MacIntel' && (nav.maxTouchPoints || 0) > 1);
};
export function langNoRecog(bcp47) {
  if (!bcp47) return false;
  if (APPLE_NO_RECOG.has(bcp47) && isAppleWebKit()) return true;
  try { return !!localStorage.getItem(NORECOG + bcp47); } catch { return false; }
}
export function markLangNoRecog(bcp47) {
  try { localStorage.setItem(NORECOG + bcp47, JSON.stringify({ at: new Date().toISOString() })); } catch { /* ignore */ }
}
export function forgetLangNoRecog() {
  try {
    const keys = [];
    for (let i = 0; i < localStorage.length; i++) keys.push(localStorage.key(i));
    for (const k of keys) if (k && k.startsWith(NORECOG)) localStorage.removeItem(k);
  } catch { /* ignore */ }
}
// the recogniser's way of saying "I do not know this language"
export const langUnsupportedError = (code) => code === 'language-not-supported';

// What to do on the next tap: this page's session choice, else what is remembered, else try everything.
// A language the phone cannot recognise always plays back only, whatever was learned for other languages.
export function planMode(lang) {
  if (langNoRecog(lang)) return { mode: 'record-only', order: 'rec-first', probe: false, learned: true, langNoRecog: true };
  let mode;
  let order = 'rec-first';
  const m = readMode();
  if (sayState.mode) mode = sayState.mode;
  else if (m) { mode = m.mode; order = m.order || 'rec-first'; } else mode = 'both';
  if (m && m.order && mode === 'both') order = m.order;
  if (!listenSupported()) mode = 'record-only';
  else if (mode !== 'record-only' && !recorderSupported()) mode = 'recognise-only';
  return { mode, order, probe: !!sayState.probe && mode === 'recognise-only', learned: !!(m || sayState.mode) };
}

// recogniser errors that mean "this phone/browser is not set up for it", not "it heard nothing"
export const setupError = (code) => code === 'service-not-allowed' || code === 'not-allowed';
