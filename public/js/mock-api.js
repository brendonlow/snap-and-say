// DEV ONLY: in-memory/localStorage implementation of the whole API. Loaded only with ?mock=1.
// Query flags: mockWord=<id> forces the recognised word, mockUnsure=1 forces confident:false,
// mockColour=<id> forces the top colour, mockVocab=sample uses only public/dev/vocab.sample.json, mockWake=1 reports ready:false for the first polls.
// Tests may also set window.__mock = { word, unsure, colour, exclude:[ids kept out of the other guesses] } before tapping the shutter.
import { ApiError } from './api.js';

const KEY = 'snapsay.mock.v1';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function loadVocab(params) {
  const tries = params && params.get('mockVocab') === 'sample' ? [new URL('../dev/vocab.sample.json', import.meta.url).href] : ['/api/vocab', new URL('../../data/vocab.json', import.meta.url).href, new URL('../dev/vocab.sample.json', import.meta.url).href];
  for (const url of tries) {
    try {
      const r = await fetch(url);
      if (!r.ok) continue;
      const j = await r.json();
      if (j && Array.isArray(j.words) && j.words.length) return j;
    } catch { /* try next */ }
  }
  throw new ApiError('No vocab found for the mock.', 500);
}

function blobToDataUrl(blob) {
  return new Promise((resolve) => {
    if (!blob) return resolve(null);
    const fr = new FileReader();
    fr.onload = () => resolve(fr.result);
    fr.onerror = () => resolve(null);
    fr.readAsDataURL(blob);
  });
}

export async function createMock(params) {
  const vocab = await loadVocab(params);
  let db;
  try { db = JSON.parse(localStorage.getItem(KEY)) || { profiles: {}, n: 0 }; } catch { db = { profiles: {}, n: 0 }; }
  const save = () => {
    try { localStorage.setItem(KEY, JSON.stringify(db)); } catch { /* quota: photos dropped next time */ }
  };
  const get = (id) => {
    const p = db.profiles[id];
    if (!p) throw new ApiError('Profile not found.', 404);
    return p;
  };
  const brief = (p) => ({ id: p.id, name: p.name, avatar: p.avatar, lang: p.lang, createdAt: p.createdAt, foundCount: Object.keys(p.finds).length });
  const rnd = (a, b) => a + Math.random() * (b - a);
  let healthCalls = 0;

  return {
    async health() {
      await sleep(80);
      healthCalls++;
      const ready = !(params.get('mockWake') === '1' && healthCalls < 3);
      return { ok: true, model: 'mock', words: vocab.words.length, ready, grader: { ready: !(window.__mock || {}).graderDown, model: 'mock-grader' } };
    },
    async vocab() { return vocab; },
    async recognise() {
      await sleep(600);
      const o = window.__mock || {};
      const forced = o.word || params.get('mockWord');
      const unsure = o.unsure ?? params.get('mockUnsure') === '1';
      const top = vocab.words.find((w) => w.id === forced) || vocab.words[Math.floor(Math.random() * vocab.words.length)];
      const others = vocab.words.filter((w) => w.id !== top.id && !(o.exclude || []).includes(w.id)).sort(() => Math.random() - 0.5).slice(0, 4);
      let s = unsure ? rnd(0.3, 0.45) : rnd(0.8, 0.95);
      const guesses = [{ id: top.id, score: +s.toFixed(3) }];
      for (const w of others) { s = Math.max(0.01, s * rnd(0.3, 0.7)); guesses.push({ id: w.id, score: +s.toFixed(3) }); }
      const cols = (vocab.colours || []).slice().sort(() => Math.random() - 0.5).slice(0, 3);
      const forcedCol = o.colour || params.get('mockColour');
      const fc = (vocab.colours || []).find((c) => c.id === forcedCol);
      if (fc) { const i = cols.findIndex((c) => c.id === fc.id); if (i >= 0) cols.splice(i, 1); cols.unshift(fc); cols.length = Math.min(cols.length, 3); }
      const colours = cols.map((c, i) => ({ id: c.id, score: +(0.6 - i * 0.2).toFixed(2) }));
      return { guesses, confident: !unsure, colours, ms: 600 };
    },
    // Scriptable grader. window.__mock.grade = { stars, heard, silent, error (HTTP status or 'offline'), delay, heardSounds, targetSounds };
    // window.__mock.graderDown = true makes health report grader.ready false and /api/grade answer 503.
    async grade(lang, wordId, wav) {
      const o = window.__mock || {};
      const g = o.grade || {};
      window.__mockGrades = (window.__mockGrades || []).concat([{ lang, wordId, bytes: wav && wav.size }]);
      await sleep(g.delay ?? 250);
      if (o.graderDown) throw new ApiError('The listening helper is still waking up.', 503);
      if (g.error === 'offline') throw new ApiError('offline', 0);
      if (g.error) throw new ApiError('mock grade error', g.error);
      if (g.silent) return { stars: 0, heard: '', silent: true, ms: 250 };
      const w = vocab.words.find((x) => x.id === wordId);
      const t = (w && w.t && w.t[lang]) || {};
      const out = { stars: g.stars ?? 3, heard: g.heard ?? t.w ?? '', alts: [], ms: 250 };
      if (g.heardSounds) out.heardSounds = g.heardSounds;
      if (g.targetSounds) out.targetSounds = g.targetSounds;
      return out;
    },
    async profiles() { return Object.values(db.profiles).map(brief); },
    async createProfile({ name, avatar, lang }) {
      if (!name || name.length > 16) throw new ApiError('Name must be 1-16 characters.', 400);
      const id = 'p' + (++db.n) + Math.random().toString(36).slice(2, 6);
      db.profiles[id] = { id, name, avatar, lang, createdAt: new Date().toISOString(), finds: {}, quests: { done: 0 } };
      save();
      return brief(db.profiles[id]);
    },
    async patchProfile(id, patch) {
      const p = get(id);
      for (const k of ['name', 'avatar', 'lang']) if (patch[k] != null) p[k] = patch[k];
      save();
      return brief(p);
    },
    async deleteProfile(id) { get(id); delete db.profiles[id]; save(); return { ok: true }; },
    async getProfile(id) {
      const p = get(id);
      return { id: p.id, name: p.name, avatar: p.avatar, lang: p.lang, createdAt: p.createdAt, finds: JSON.parse(JSON.stringify(p.finds)), quests: { ...p.quests } };
    },
    async saveFind(id, wordId, blob) {
      const p = get(id);
      const now = new Date().toISOString();
      const f = p.finds[wordId] || { count: 0, firstAt: now, lastAt: now, stars: {}, photo: null };
      f.count++;
      f.lastAt = now;
      const url = await blobToDataUrl(blob);
      if (url) f.photo = url;
      p.finds[wordId] = f;
      save();
      return JSON.parse(JSON.stringify(f));
    },
    async saveStars(id, { wordId, lang, stars }) {
      const p = get(id);
      const f = p.finds[wordId];
      if (!f) throw new ApiError('Find that word first.', 404);
      f.stars[lang] = Math.max(f.stars[lang] || 0, stars);
      save();
      return JSON.parse(JSON.stringify(f));
    },
    async saveQuest(id, { ok }) {
      const p = get(id);
      if (ok) p.quests.done++;
      save();
      return { done: p.quests.done };
    },
  };
}
