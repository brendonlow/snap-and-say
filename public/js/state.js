// Shared app state and vocab helpers.
import { api, isLocal } from './api.js';
import { speak, prepareSpeech } from './speech.js';
import { notice } from './ui.js';

const KEY = 'snapsay.profile';

export const S = {
  vocab: null,
  words: new Map(),
  cats: new Map(),
  colours: new Map(),
  langs: new Map(),
  profileId: localStorage.getItem(KEY) || null,
  profile: null,
  result: null, // current snap result
  snapCtx: { mode: 'free' }, // 'free' | 'quest'
  run: null, // current quest run
  pendingFind: null, // in-flight find save (deferred from the reveal screen)
};

export function indexVocab(v) {
  S.vocab = v;
  S.words = new Map(v.words.map((w) => [w.id, w]));
  S.cats = new Map((v.categories || []).map((c) => [c.id, c]));
  S.colours = new Map((v.colours || []).map((c) => [c.id, c]));
  S.langs = new Map(v.languages.map((l) => [l.id, l]));
}

export function setProfile(id) {
  S.profileId = id;
  S.profile = null;
  try {
    if (id) localStorage.setItem(KEY, id);
    else localStorage.removeItem(KEY);
  } catch { /* ignore */ }
}

// The profile we already hold for the signed-in child, if any (no waiting, no fetching).
export const cachedProfile = () => (S.profile && S.profile.id === S.profileId ? S.profile : null);

export async function ensureProfile(fresh = false) {
  if (S.pendingFind) { try { await S.pendingFind; } catch { /* already reported */ } }
  if (!S.profileId) return null;
  if (!fresh && S.profile && S.profile.id === S.profileId) return S.profile;
  try {
    S.profile = await api.getProfile(S.profileId);
    prepareSpeech(S.langs.get(S.profile && S.profile.lang)?.bcp47); // a language with pre-recorded clips: load them, prime the audio element
  } catch (e) {
    if (e.status === 404) { setProfile(null); return null; }
    if (S.profile && S.profile.id === S.profileId) return S.profile; // keep going with what we have
    throw e;
  }
  return S.profile;
}

export const lang = () => S.langs.get(S.profile?.lang) || S.vocab.languages[0];
export const wordT = (word, l = lang()) => (word.t && word.t[l.id]) || { w: word.en };
export const colourT = (c, l = lang()) => (c.t && c.t[l.id]) || { w: c.en };
// The small English line under a word is only useful when the word is not already English.
export const showEn = (item, l = lang()) => {
  const t = (item.t && item.t[l.id]) || null;
  return !(t && String(t.w).trim().toLowerCase() === String(item.en).trim().toLowerCase());
};

export function totalStars() {
  const id = S.profile?.lang;
  return Object.values(S.profile?.finds || {}).reduce((n, f) => n + ((f.stars && f.stars[id]) || 0), 0);
}

// Fill a phrase template. Returns { text, rom }.
export function phrase(key, { word, colour } = {}) {
  const l = lang();
  const p = (S.vocab.phrases || {})[l.id] || {};
  let wt = word ? wordT(word, l) : null;
  let ct = colour ? colourT(colour, l) : null;
  const fill = (tpl, useRom) => {
    if (!tpl) return '';
    return tpl
      .replaceAll('{w}', wt ? (useRom ? wt.r || wt.w : wt.w) : '')
      .replaceAll('{a}', wt ? (useRom ? wt.r || wt.a || wt.w : wt.a || wt.w) : '')
      .replaceAll('{c}', ct ? (useRom ? ct.r || ct.w : ct.w) : '');
  };
  const raw = key === 'praise' ? (p.praise || ['Yay!'])[Math.floor(Math.random() * (p.praise || [1]).length)] : p[key];
  const idx = key === 'praise' ? (p.praise || []).indexOf(raw) : -1;
  const rom = key === 'praise' ? (p.r?.praise || [])[idx] : p.r?.[key];
  return { text: fill(raw, false), rom: rom ? fill(rom, true) : '' };
}

export function say(key, vars, opts) {
  return speak(phrase(key, vars).text, lang().bcp47, opts);
}

export function sayWord(word, opts) {
  return speak(wordT(word).w, lang().bcp47, opts);
}

export async function saveFind(wordId, blob, keepalive = false) {
  try {
    const f = await api.saveFind(S.profile.id, wordId, blob, keepalive);
    S.profile.finds[wordId] = f;
    return f;
  } catch (e) {
    notice(e && e.storage ? e.message : isLocal() ? "I couldn't save that sticker. Please snap it again later." : "I couldn't save that sticker. Check the connection and snap it again later.");
    return null;
  }
}

// Local mode only: a failed save to this phone's storage must never be silent. (Server mode failures stay quiet, as before.)
export function reportStorage(e) {
  if (e && e.storage) notice(e.message);
}

export function photoFor(wordId) {
  const f = S.profile?.finds?.[wordId];
  if (f && f.photo) return f.photo;
  if (S.result && S.result.wordId === wordId) return S.result.url;
  return null;
}
