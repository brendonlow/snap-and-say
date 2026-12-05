// Scoring of spoken words. Pure functions, no DOM, so node can import this file for unit tests.
// Chinese (zh Mandarin, yue Cantonese) is graded by SOUND: a recogniser often returns a homophone for a short word,
// so characters are turned into toneless syllables with the Unihan reading tables (public/data/readings-*.json).
// Other languages compare text.

// ---- text normalisation ----
// Leading articles are stripped only for the language they belong to.
const ARTICLES = {
  es: /^(el|la|los|las|un|una)\s+/,
  fr: /^(le|la|les|un|une)\s+/,
  it: /^(il|lo|la|i|gli|le|un|una|uno)\s+/,
  en: /^(a|an|the)\s+/,
};
const ELISION = new Set(['fr', 'it']);

export function normalise(s, langId) {
  s = String(s || '').toLowerCase().trim();
  const art = ARTICLES[langId];
  if (ELISION.has(langId)) s = s.replace(/^l['’]\s*/, '');
  if (art) s = s.replace(art, '');
  if (ELISION.has(langId)) s = s.replace(/^l['’]\s*/, '');
  if (/^[\p{Script=Latin}\p{P}\p{S}\p{Z}\p{N}]*$/u.test(s)) {
    s = s.normalize('NFD').replace(/\p{M}/gu, '');
  } else {
    s = s.normalize('NFC');
  }
  return s.replace(/[\p{P}\p{S}\s]/gu, '');
}

export function editDistance(a, b, same = (x, y) => x === y) {
  const A = typeof a === 'string' ? [...a] : a;
  const B = typeof b === 'string' ? [...b] : b;
  let prev = Array.from({ length: B.length + 1 }, (_, i) => i);
  for (let i = 1; i <= A.length; i++) {
    const cur = [i];
    for (let j = 1; j <= B.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (same(A[i - 1], B[j - 1]) ? 0 : 1));
    }
    prev = cur;
  }
  return prev[B.length];
}

const CJK = /[぀-鿿가-힯]/;

// ---- reading tables ----
const tables = { zh: null, yue: null }; // { chars: Map<char, string[]>, sylls: Set<string> }

// json = the parsed readings-<lang>.json ({ r: { reading: "chars" } }).
export function setReadings(langId, json) {
  const chars = new Map();
  const sylls = new Set();
  for (const [reading, list] of Object.entries(json.r || {})) {
    sylls.add(reading);
    for (const ch of list) {
      const a = chars.get(ch);
      if (a) a.push(reading); else chars.set(ch, [reading]);
    }
  }
  tables[langId] = { chars, sylls };
}
export const hasReadings = (langId) => !!tables[langId];

const loading = {};
// Browser only: fetch a language's table once (relative to this module, so it works under any base path).
export function loadReadings(langId) {
  if (langId !== 'zh' && langId !== 'yue') return Promise.resolve(false);
  if (tables[langId]) return Promise.resolve(true);
  loading[langId] ??= fetch(new URL(`../data/readings-${langId}.json`, import.meta.url))
    .then((r) => (r.ok ? r.json() : Promise.reject(new Error('readings ' + r.status))))
    .then((j) => { setReadings(langId, j); return true; })
    .catch(() => { delete loading[langId]; return false; });
  return loading[langId];
}

// ---- syllables ----
const IDEO = /[㐀-䶿一-鿿豈-﫿]/u;
const ZH_INITIALS = ['zh', 'ch', 'sh', 'b', 'p', 'm', 'f', 'd', 't', 'n', 'l', 'g', 'k', 'h', 'j', 'q', 'x', 'r', 'z', 'c', 's', 'y', 'w'];
const YUE_INITIALS = ['gw', 'kw', 'ng', 'b', 'p', 'm', 'f', 'd', 't', 'n', 'l', 'g', 'k', 'h', 'w', 'z', 'c', 's', 'j'];

export function splitSyllable(s, langId) {
  for (const i of langId === 'yue' ? YUE_INITIALS : ZH_INITIALS) {
    if (s.startsWith(i) && s.length > i.length) return [i, s.slice(i.length)];
  }
  return ['', s];
}

// Toneless lowercase Latin form: no tone digits or marks, u-umlaut as v (matches the tables).
const plain = (s) => s.toLowerCase().normalize('NFD').replace(/ü/g, 'v').replace(/\p{M}/gu, '');

// All ways to cut a toneless string into known syllables (capped); the caller picks one.
function segmentations(s, sylls, cap = 40) {
  const out = [];
  const walk = (i, acc) => {
    if (out.length >= cap) return;
    if (i === s.length) { out.push(acc.slice()); return; }
    for (let j = Math.min(s.length, i + 6); j > i; j--) {
      const piece = s.slice(i, j);
      if (sylls.has(piece)) { acc.push(piece); walk(j, acc); acc.pop(); }
    }
  };
  walk(0, []);
  return out;
}

function splitLatin(token, langId, wantCount) {
  const t = tables[langId];
  if (!t || t.sylls.has(token) || !/^[a-z]+$/.test(token)) return [token];
  const segs = segmentations(token, t.sylls);
  if (!segs.length) return [token];
  return segs.find((x) => x.length === wantCount) || segs.reduce((a, b) => (b.length < a.length ? b : a));
}

// Text -> sequence of syllable alternatives: [["niu"], ["liu","you"], ...]. Characters use the table (every reading is an
// alternative); Latin text (pinyin/jyutping, with or without tones) is taken as syllables; anything else stays as itself.
export function soundSeq(text, langId) {
  const t = tables[langId];
  const out = [];
  let word = '';
  const flush = () => {
    if (!word) return;
    const w = plain(word);
    for (const piece of w.split(/(\d+)/)) {
      if (!piece) continue;
      if (/^\d+$/.test(piece)) { if (w === piece) out.push([piece]); continue; } // a bare number is a word, a tone digit is not
      if (/^[a-z]+$/.test(piece)) for (const s of splitLatin(piece, langId)) out.push([s]);
      else out.push([piece]);
    }
    word = '';
  };
  for (const ch of String(text || '').normalize('NFC')) {
    if (IDEO.test(ch)) { flush(); out.push(t?.chars.get(ch) || [ch]); } else if (/[\p{L}\p{N}\p{M}]/u.test(ch)) word += ch;
    else flush();
  }
  flush();
  return out;
}

// Target syllable sequences for a vocab word. `r` is authoritative; the table fills in for `alt` and for a missing `r`.
export function targetSeqs(t, langId) {
  const seqs = [];
  const w = String(t.w || '');
  const nChars = [...w].filter((c) => IDEO.test(c)).length;
  let fromR = null;
  if (t.r) {
    const toks = String(t.r).split(/[\s'’\-·/,]+/).map((x) => plain(x).replace(/\d+/g, '')).filter(Boolean);
    const cut = [];
    for (const tok of toks) cut.push(...(/^[a-z]+$/.test(tok) ? splitLatin(tok, langId, toks.length === 1 ? nChars : undefined) : [tok]));
    if (cut.length) fromR = cut.map((s) => [s]);
  }
  if (fromR) seqs.push(fromR);
  else if (IDEO.test(w)) seqs.push(soundSeq(w, langId));
  for (const a of t.alt || []) { const s = soundSeq(a, langId); if (s.length) seqs.push(s); }
  return seqs;
}

const overlap = (a, b) => a.some((x) => b.includes(x));

// Two syllable alternatives that differ only in the initial or only in the final.
function nearSyllable(a, b, langId) {
  for (const x of a) {
    for (const y of b) {
      if (x === y) continue;
      const [xi, xf] = splitSyllable(x, langId);
      const [yi, yf] = splitSyllable(y, langId);
      if ((xi !== yi && xf === yf) || (xi === yi && xf !== yf)) return true;
    }
  }
  return false;
}

// 3 = same sound (or the target inside what was heard), 2 = close, 1 = anything else.
function cmpSeq(T, G, langId) {
  const L = G.length;
  if (!L || !T.length) return 1;
  let best = 1;
  for (let i = 0; i + L <= T.length; i++) {
    let miss = 0;
    let near = false;
    for (let k = 0; k < L; k++) {
      if (!overlap(T[i + k], G[k])) { miss++; near = nearSyllable(T[i + k], G[k], langId); }
    }
    if (miss === 0) return 3;
    // "close" needs the same number of syllables: a longer different word that shares one near-miss syllable
    // (ping guo vs gou) is a different word, not a near miss.
    if (miss === 1 && T.length === L && (L >= 2 || near)) best = 2;
  }
  if (best < 2 && L >= 2 && editDistance(T, G, overlap) <= 1) best = 2;
  return best;
}

export function scoreSound(transcripts, t, langId) {
  const exact = new Set([t.w, t.a, ...(t.alt || []), t.r].filter(Boolean).map((x) => normalise(x, langId)).filter(Boolean));
  const targets = targetSeqs(t, langId);
  let best = 1;
  for (const raw of transcripts || []) {
    const s = normalise(raw, langId);
    if (!s) continue;
    if (exact.has(s)) return 3;
    const T = soundSeq(raw, langId);
    for (const G of targets) {
      best = Math.max(best, cmpSeq(T, G, langId));
      if (best === 3) return 3;
    }
  }
  return best;
}

export const showSeq = (seq) => seq.map((a) => a.join('/')).join(' ');

function scoreText(transcripts, t, langId) {
  const norm1 = (x) => normalise(x, langId);
  const targets = [t.w, t.a, ...(t.alt || []), t.r].filter(Boolean).map(norm1).filter(Boolean);
  let best = 1;
  for (const raw of transcripts || []) {
    const s = norm1(raw);
    if (!s) continue;
    for (const g of targets) {
      if (s === g) return 3;
      const short = s.length < g.length ? s : g;
      const long = short === s ? g : s;
      if (long.includes(short) && (short.length >= 2 || CJK.test(short))) best = Math.max(best, 2);
      else if (editDistance(s, g) / Math.max(s.length, g.length) <= 0.34) best = Math.max(best, 2);
    }
  }
  return best;
}

// 3 = match, 2 = close, 1 = any attempt. Never 0.
export function scoreSpeech(transcripts, t, langId) {
  if (langId === 'zh' || langId === 'yue') return scoreSound(transcripts, t, langId);
  return scoreText(transcripts, t, langId);
}
