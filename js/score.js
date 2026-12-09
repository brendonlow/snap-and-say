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
// v1 files have toneless readings ("niu"); v2 files carry the tone number ("niu2": Mandarin 1-5, Jyutping 1-6). Either way `chars`/`sylls`
// stay toneless, exactly as scoreSpeech and the server expect; v2 adds `toned` (char -> toned readings) for gradeSpeech.
export function setReadings(langId, json) {
  const chars = new Map();
  const sylls = new Set();
  const toned = (json.v | 0) >= 2 ? new Map() : null;
  for (const [reading, list] of Object.entries(json.r || {})) {
    const base = toned ? reading.replace(/\d$/, '') : reading;
    sylls.add(base);
    for (const ch of list) {
      const a = chars.get(ch);
      if (!a) chars.set(ch, [base]); else if (!a.includes(base)) a.push(base);
      if (toned) { const b = toned.get(ch); if (b) b.push(reading); else toned.set(ch, [reading]); }
    }
  }
  tables[langId] = { chars, sylls, toned };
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
  if (langId === 'vi' || langId === 'ne') {
    // Tone-aware (vi) / spelling-tolerant (ne) via the strict grader, floored at 1 because this scorer never gives 0.
    // Nepali keeps the lenient text scorer as well, so a transcript that merely contains the word still counts as close.
    const strict = Math.max(1, ...(transcripts || []).map((x) => gradeSpeech([x], t, langId).stars));
    return langId === 'ne' ? Math.max(strict, scoreText(transcripts, t, langId)) : strict;
  }
  return scoreText(transcripts, t, langId);
}

// =====================================================================================================================
// gradeSpeech: the LOCAL-mode grader (phone only). Stars here mean "the recogniser's result shows the child said the word".
// scoreSpeech above is left exactly as it was (the Mac server imports it); this is a stricter, separate test.
//
//   gradeSpeech(result, t, langId) -> { stars: 0|1|2|3, reason, heard, heardSounds?, targetSounds? }
//   result = { final: string[] | null, last: string[] }  (a plain string[] counts as a final result)
// Which transcripts count: the FINAL result's alternatives when a final arrived, otherwise only the LAST interim result's.
// Earlier interim guesses are never graded. The best alternative decides.
//   3  the target word itself (w, a, an alt; or its romanisation) after normalisation, or the same inside a short carrier phrase
//      ("这是牛", "it's a spoon"); Mandarin/Cantonese: the same sound including the tone (a homophone)
//   2  right syllables but a tone differs; or (2+ syllables) one syllable off in only its initial or only its final;
//      other languages: normalised edit distance <= 0.2 on words of 4+ letters
//   1  clearly trying: one syllable of a multi-syllable word wrong; a one-syllable word with the right initial or final;
//      other languages: edit distance <= 0.34 (words of 4 letters or fewer also need the same first or last letter)
//   0  anything else, including a longer different word that merely contains the sound ("鱼" vs "雨伞", "cat" vs "caterpillar")

const TONE_MARKS = { '\u0304': 1, '\u0301': 2, '\u030c': 3, '\u0300': 4 };
const CARRIER_WORDS = {
  en: 'it its s is this that thats there here a an the my one i said say look see oh',
  es: 'es esto eso un una el la los las mira mi este esta yo digo ese esa aqui ahi hay que soy',
  fr: 'c est ce cest un une le la les l voici voila ca cela mon ma mes je dis regarde il y a sont ces des du de',
  it: 'e questo questa un una uno il lo la i gli le l ecco mio mia io dico guarda sono quello quella',
};
const CARRIER_AFFIX = {
  zh: { pre: ['这个是', '這個是', '这是', '這是', '它是', '那是', '那个是', '我说', '我說', '我要', '一个', '一個', '一只', '一隻', '一头', '一頭', '一条', '一條', '一把', '这', '這', '是', '说', '說'], suf: ['啊', '呀', '吧', '啦', '的', '呢', '嘛', '了', '哦', '喔'] },
  yue: { pre: ['呢個係', '呢个系', '呢個是', '呢隻係', '呢啲係', '佢係', '呢隻', '呢個', '我話', '我講', '我要', '一隻', '一個', '一條', '一頭', '係', '系'], suf: ['啊', '呀', '喇', '啦', '囉', '嘅', '㗎', '呢', '喎', '咯', '嘛', '喔', '哦'] },
  ja: { pre: ['これは', 'それは', 'あれは', 'これ', 'それ', 'あれ', 'ほら', '私は', 'わたしは', 'ぼくは'], suf: ['ですよ', 'ですね', 'です', 'だよね', 'だよ', 'だね', 'だな', 'だ', 'よ', 'ね'] },
  ko: { pre: ['이건', '이것은', '이거는', '이거', '이것', '저건', '그건'], suf: ['이에요', '예요', '입니다', '이야', '이다', '이라고요', '이라고', '라고요', '라고', '야', '요', '은', '는', '이', '가', '을', '를'] },
};

const fold = (s) => {
  s = String(s || '').toLowerCase().trim();
  return /^[\p{Script=Latin}\p{P}\p{S}\p{Z}\p{N}]*$/u.test(s) ? s.normalize('NFD').replace(/\p{M}/gu, '') : s.normalize('NFC');
};
const wordTokens = (s) => fold(s).replace(/[\p{P}\p{S}]+/gu, ' ').split(/\s+/).filter(Boolean);
const leadStrip = (s, langId) => {
  s = fold(s);
  if (ELISION.has(langId)) s = s.replace(/^l['’]\s*/, '');
  const art = ARTICLES[langId];
  return art ? s.replace(art, '') : s;
};
const idxOf = (a, b) => { for (let i = 0; i + b.length <= a.length; i++) if (b.every((x, j) => a[i + j] === x)) return i; return -1; };

// strip one carrier from the front and/or back, repeatedly (CJK strings without spaces)
function carrierStripped(s, langId) {
  const aff = CARRIER_AFFIX[langId];
  const out = new Set();
  if (!aff) return out;
  const pre = [...aff.pre].sort((a, b) => b.length - a.length);
  const suf = [...aff.suf].sort((a, b) => b.length - a.length);
  let cur = s;
  for (let pass = 0; pass < 3; pass++) {
    let changed = false;
    for (const p of pre) if (cur.length > p.length && cur.startsWith(p)) { cur = cur.slice(p.length); changed = true; break; }
    for (const q of suf) if (cur.length > q.length && cur.endsWith(q)) { cur = cur.slice(0, -q.length); changed = true; break; }
    if (!changed) break;
    out.add(cur);
  }
  return out;
}

// ---- Latin/kana/hangul languages: text comparison ----
function gradeText(x, t, langId) {
  const targets = [t.w, t.a, ...(t.alt || []), t.r].filter(Boolean);
  const forms = [...new Set(targets.map((g) => normalise(g, langId)).filter(Boolean))];
  const hx = normalise(x, langId);
  if (!hx) return { stars: 0, reason: 'nothing' };
  if (forms.includes(hx)) return { stars: 3, reason: 'exact' };
  if (CARRIER_AFFIX[langId]) { for (const c of carrierStripped(hx, langId)) if (forms.includes(c)) return { stars: 3, reason: 'carrier' }; } else {
    const stop = new Set((CARRIER_WORDS[langId] || '').split(' '));
    const hT = wordTokens(x);
    for (const g of targets) {
      const gT = wordTokens(leadStrip(g, langId));
      if (!gT.length) continue;
      const i = idxOf(hT, gT);
      if (i < 0) continue;
      const extra = [...hT.slice(0, i), ...hT.slice(i + gT.length)];
      if (extra.length <= 4 && extra.every((w) => stop.has(w))) return { stars: 3, reason: 'carrier' };
    }
  }
  let best = { stars: 0, reason: 'off' };
  for (const g of forms) {
    const A = [...hx];
    const B = [...g];
    const d = editDistance(A, B) / Math.max(A.length, B.length);
    if (B.length >= 4 && d <= 0.2) { if (best.stars < 2) best = { stars: 2, reason: 'close-spelling' }; continue; }
    if (d <= 0.34 && (B.length > 4 || A[0] === B[0] || A[A.length - 1] === B[B.length - 1]) && best.stars < 1) best = { stars: 1, reason: 'attempt' };
  }
  return best;
}

// ---- Mandarin / Cantonese: by sound, with tones ----
const toneOf = (r) => { const m = /(\d)$/.exec(r); return m ? m[1] : ''; };
const baseOf = (r) => r.replace(/\d$/, '');

// "nǎiniú" / "ngau4 jau4 gwo2" -> ['nai3', 'niu2'] / [...], or null if it cannot be cut into known syllables
function tonedFromR(r, langId) {
  const tb = tables[langId];
  if (langId === 'yue') { const m = String(r).toLowerCase().match(/[a-z]+[1-6]/g); return m && m.length ? m : null; }
  if (!tb) return null;
  const out = [];
  const toks = String(r).split(/[\s'’\-·/,]+/).filter(Boolean);
  for (const tok of toks) {
    const d = tok.toLowerCase().normalize('NFD');
    let base = '';
    const tAt = [];
    for (const ch of d) {
      if (TONE_MARKS[ch]) { tAt[base.length - 1] = TONE_MARKS[ch]; continue; }
      if (ch === '\u0308') { if (base.endsWith('u')) base = base.slice(0, -1) + 'v'; continue; }
      if (/\d/.test(ch)) { tAt[base.length - 1] = +ch; continue; }
      if (/[a-z]/.test(ch)) base += ch;
    }
    const segs = segmentations(base, tb.sylls);
    if (!segs.length) return null;
    const seg = segs.reduce((a, b) => (b.length < a.length ? b : a));
    let at = 0;
    for (const sy of seg) {
      let tone = 5;
      for (let k = at; k < at + sy.length; k++) if (tAt[k]) tone = tAt[k];
      out.push(sy + tone);
      at += sy.length;
    }
  }
  return out.length ? out : null;
}

// the ways a vocab word can sound: [[ ['niu2'] ... ], ...] (per target: per syllable: allowed toned readings)
function soundTargets(t, langId) {
  const tb = tables[langId];
  const seqs = [];
  const ideo = (str) => { const cs = [...String(str || '')]; return cs.every((c) => IDEO.test(c)) ? cs : null; };
  const fromTable = (cs) => cs.map((c) => (tb && tb.toned && tb.toned.get(c)) || (tb && tb.chars.get(c)) || [c]);
  const wc = ideo(t.w);
  if (wc) {
    const r = t.r ? tonedFromR(t.r, langId) : null;
    seqs.push(r && r.length === wc.length ? r.map((x) => [x]) : fromTable(wc));
  }
  for (const a of t.alt || []) { const cs = ideo(a); if (cs) seqs.push(fromTable(cs)); }
  return seqs;
}

// Sounds a recogniser (or a small child) really mixes up: voiced/unvoiced and aspirated pairs, n/l, front/back nasal endings,
// the stopped endings -p/-t/-k. Only these count as "one sound slightly off"; any other change is a different syllable.
const NEAR_INIT = { zh: ['b p', 'd t', 'g k', 'j q', 'z c', 'zh ch', 'z zh', 'c ch', 's sh', 'n l', 'l r', 'f h'], yue: ['b p', 'd t', 'g k', 'z c', 'gw kw', 'n l', 'ng n', 'ng ', 'z j', 's c'] };
const NEAR_FIN = { zh: ['an ang', 'en eng', 'in ing', 'uan uang', 'ian iang', 'un ong', 'ong eng'], yue: ['an ang', 'en eng', 'in ing', 'aan aang', 'at ak', 'aat aak', 'it ik', 'ut uk', 'ap at', 'at ap', 'on ong', 'un ung', 'aa a'] };
const nearPair = (table, langId, a, b) => (table[langId] || []).some((p) => { const [x, y = ''] = p.split(' '); return (a === x && b === y) || (a === y && b === x); });

// how one heard syllable (set of readings) relates to one wanted syllable (set): same | tone | near | init | fin | diff
function syllRel(want, got, langId) {
  let best = 'diff';
  const rank = { same: 5, tone: 4, near: 3, init: 2, fin: 2, diff: 0 };
  for (const w of want) {
    for (const g of got) {
      const wb = baseOf(w);
      const gb = baseOf(g);
      let rel;
      if (wb === gb) {
        const a = toneOf(w);
        const b = toneOf(g);
        rel = !a || !b || a === b ? 'same' : 'tone'; // (no tone data in a v1 table: tones are not compared)
      } else {
        const [wi, wf] = splitSyllable(wb, langId);
        const [gi, gf] = splitSyllable(gb, langId);
        rel = wi === gi && wf !== gf ? 'fin' : wf === gf && wi !== gi ? 'init' : 'diff'; // 'fin' = only the final differs
        if (rel === 'init' && nearPair(NEAR_INIT, langId, wi, gi)) rel = 'near';
        else if (rel === 'fin' && nearPair(NEAR_FIN, langId, wf, gf)) rel = 'near';
      }
      if (rank[rel] > rank[best]) best = rel;
      if (best === 'same') return best;
    }
  }
  return best;
}

function cmpSound(S, G, langId) {
  if (!S.length || S.length !== G.length) return { stars: 0, reason: 'off' };
  const rel = S.map((w, i) => syllRel(w, G[i], langId));
  if (rel.every((r) => r === 'same')) return { stars: 3, reason: 'same-sound' };
  if (rel.every((r) => r === 'same' || r === 'tone')) return { stars: 2, reason: 'tone-off' };
  const bad = rel.filter((r) => r !== 'same' && r !== 'tone');
  if (S.length === 1) return bad[0] === 'diff' ? { stars: 0, reason: 'off' } : { stars: 1, reason: 'attempt' }; // right initial or right final
  if (bad.length === 1) return bad[0] === 'near' ? { stars: 2, reason: 'one-sound-off' } : { stars: 1, reason: 'one-syllable-off' };
  return { stars: 0, reason: 'off' };
}

function gradeSound(x, t, langId) {
  const tb = tables[langId];
  const exact = new Set([t.w, t.a, ...(t.alt || []), t.r].filter(Boolean).map((g) => normalise(g, langId)).filter(Boolean));
  const hx = normalise(x, langId);
  if (!hx) return { stars: 0, reason: 'nothing' };
  if (exact.has(hx)) return { stars: 3, reason: 'exact' };
  const cands = [hx, ...carrierStripped(hx, langId)];
  for (const c of cands.slice(1)) if (exact.has(c)) return { stars: 3, reason: 'carrier' };
  let best = { stars: 0, reason: 'off' };
  if (!tb) return best;
  const targets = soundTargets(t, langId);
  for (const c of cands) {
    const cs = [...c];
    if (!cs.every((ch) => IDEO.test(ch))) continue;
    const G = cs.map((ch) => (tb.toned && tb.toned.get(ch)) || tb.chars.get(ch) || [ch]);
    for (const S of targets) {
      const r = cmpSound(S, G, langId);
      if (r.stars > best.stars) best = { ...r, heardSeq: G, targetSeq: S, carrier: c !== hx };
    }
  }
  return best;
}

// ---- Vietnamese: per syllable, with tones ----
// A syllable is (base, tone): the five tone marks are lifted off, the vowel-quality marks (â ă ê ô ơ ư) and đ stay in the base.
// That also makes old-style and new-style tone placement (hoà / hòa) the same thing.
const VI_TONES = { '́': 'acute', '̀': 'grave', '̉': 'hook', '̃': 'tilde', '̣': 'dot' };
const VI_VOWELS = 'aeiouyâăêôơư';
const viSyllables = (s) => String(s || '').toLowerCase().replace(/[\p{P}\p{S}]+/gu, ' ').split(/\s+/).filter(Boolean);
function viSyll(s) {
  let base = '';
  let tone = '';
  for (const ch of s.normalize('NFD')) { if (VI_TONES[ch]) tone = VI_TONES[ch]; else base += ch; }
  base = base.normalize('NFC');
  // sĩ / sỹ, kĩ / kỹ: a lone y after a consonant is the same vowel as i (never uy/ui, ay/ai: those are different words)
  const folded = new RegExp(`^([^${VI_VOWELS}]+)y$`, 'u').test(base) ? base.slice(0, -1) + 'i' : base;
  return { b: folded, tone };
}
const viSeq = (s) => viSyllables(s).map(viSyll);
const viKey = (y) => y.b + '|' + y.tone;
const viPlain = (seq) => seq.map((y) => y.b).join('').normalize('NFD').replace(/\p{M}/gu, '').replace(/đ/g, 'd');
// Carrier phrases ("this is", "one", classifiers), as syllable lists, longest first. Compared with the tone, so cải is not cái.
const VI_CARRIERS = ['đây là', 'đó là', 'kia là', 'là', 'một', 'con', 'cái', 'quả', 'trái', 'chiếc', 'bông', 'cây', 'quyển', 'cuốn', 'tờ', 'đôi', 'bức', 'ngôi', 'củ', 'hạt']
  .map((p) => viSeq(p).map(viKey)).sort((a, b) => b.length - a.length);

// Heard syllables with leading carriers taken off, one pass at a time. A carrier is never taken off when a target form itself
// starts with that syllable, and something must be left over.
function viStripped(H, forms) {
  const guard = new Set(forms.map((f) => viKey(f[0])));
  const out = [];
  let cur = H;
  for (let pass = 0; pass < 3; pass++) {
    const hit = VI_CARRIERS.find((c) => c.length < cur.length && !guard.has(c[0]) && c.every((k, i) => viKey(cur[i]) === k));
    if (!hit) break;
    cur = cur.slice(hit.length);
    out.push(cur);
  }
  return out;
}

const viCore = (seq) => {
  let cur = seq;
  for (let pass = 0; pass < 3; pass++) {
    const hit = VI_CARRIERS.find((c) => c.length < cur.length && c.every((k, i) => viKey(cur[i]) === k));
    if (!hit) break;
    cur = cur.slice(hit.length);
  }
  return cur;
};

function gradeVi(x, t) {
  const forms = [t.w, t.a, ...(t.alt || [])].filter(Boolean).map(viSeq).filter((s) => s.length);
  const H = viSeq(x);
  if (!H.length) return { stars: 0, reason: 'nothing' };
  if (!forms.length) return { stars: 0, reason: 'off' };
  const cands = [{ seq: H, carrier: false }, ...viStripped(H, forms).map((seq) => ({ seq, carrier: true }))];
  let best = { stars: 0, reason: 'off' };
  for (const c of cands) {
    for (const G of forms) {
      if (c.seq.length !== G.length || !c.seq.every((y, i) => y.b === G[i].b)) continue;
      if (c.seq.every((y, i) => y.tone === G[i].tone)) return { stars: 3, reason: c.carrier ? 'carrier' : 'exact' };
      if (best.stars < 2) best = { stars: 2, reason: 'tone-off' };
    }
  }
  if (best.stars >= 2) return best;
  // Not the right syllables: at most one star, for the same letters once every mark is gone (vowel quality or đ wrong), or a close spelling.
  // The target side is compared without its classifier, or a shared "con" would make unrelated animals look alike.
  for (const c of cands) {
    const a = [...viPlain(c.seq)];
    for (const G of forms) {
      const b = [...viPlain(viCore(G))];
      if (!a.length || !b.length) continue;
      if (a.join('') === b.join('')) return { stars: 1, reason: 'marks-off' };
      const d = editDistance(a, b) / Math.max(a.length, b.length);
      if (d <= 0.34 && (b.length > 4 || a[0] === b[0] || a[a.length - 1] === b[b.length - 1])) best = { stars: 1, reason: 'attempt' };
    }
  }
  return best;
}

// ---- Nepali: Devanagari compared on a folded key ----
// Recognisers and writers differ on exactly these: ZWJ/ZWNJ, chandrabindu vs anusvara, short vs long i and u, the nukta.
// Consonants are never folded (ब and व stay different). Danda and punctuation go.
const neDev = (s) => String(s || '').normalize('NFD').replace(/[‌‍़]/g, '')
  .replace(/ँ/g, 'ं').replace(/ि/g, 'ी').replace(/इ/g, 'ई').replace(/ु/g, 'ू').replace(/उ/g, 'ऊ');
const neKey = (s) => neDev(String(s || '').toLowerCase()).replace(/[\p{P}\p{S}\s]/gu, '');
const neLatin = (s) => String(s || '').toLowerCase().normalize('NFD').replace(/\p{M}/gu, '').replace(/[^a-z0-9]/g, '');
const neTokens = (s) => String(s || '').replace(/[\p{P}\p{S}]+/gu, ' ').split(/\s+/).filter(Boolean);
const NE_LEAD = ['यो', 'एउटा'];
const NE_TRAIL = ['हो'];
const NE_LEAD_LATIN = ['yo', 'euta', 'uta'];
const NE_TRAIL_LATIN = ['ho'];

// "यो कुकुर हो" -> the keys of: all of it, without यो/एउटा in front, without हो behind, both. A carrier is kept when a target form
// itself starts (or ends) with it.
function neVariants(tokens, key, lead, trail, forms) {
  const leadK = new Set(lead.map(key));
  const trailK = new Set(trail.map(key));
  const ks = tokens.map(key);
  const out = new Set();
  const maxLead = (() => { let n = 0; while (n < ks.length - 1 && leadK.has(ks[n]) && !forms.some((f) => f.startsWith(ks[n]))) n++; return n; })();
  const canTrail = ks.length > 1 && trailK.has(ks[ks.length - 1]) && !forms.some((f) => f.endsWith(ks[ks.length - 1]));
  for (let a = 0; a <= maxLead; a++) {
    for (const b of canTrail ? [0, 1] : [0]) {
      const part = ks.slice(a, ks.length - b);
      if (part.length) out.add(part.join(''));
    }
  }
  return [...out];
}

function gradeNe(x, t) {
  const text = String(x || '');
  if (!neKey(text) && !neLatin(text)) return { stars: 0, reason: 'nothing' };
  if (/\p{Script=Devanagari}/u.test(text)) {
    const forms = [...new Set([t.w, t.a, ...(t.alt || [])].filter(Boolean).map(neKey).filter(Boolean))];
    const vs = neVariants(neTokens(text), neKey, NE_LEAD, NE_TRAIL, forms);
    const whole = neKey(text);
    if (forms.includes(whole)) return { stars: 3, reason: 'exact' };
    for (const v of vs) if (forms.includes(v)) return { stars: 3, reason: 'carrier' };
    // near miss on code points, one star at most: one matra changes a Nepali word, so "close" is never enough for 2
    for (const v of [whole, ...vs]) {
      const A = [...v];
      for (const g of forms) {
        const B = [...g];
        if (editDistance(A, B) / Math.max(A.length, B.length) <= 0.34 && (B.length > 4 || A[0] === B[0] || A[A.length - 1] === B[B.length - 1])) return { stars: 1, reason: 'attempt' };
      }
    }
    return { stars: 0, reason: 'off' };
  }
  // Latin letters: a recogniser that answered in romanised Nepali. Matched against `r`.
  const r = neLatin(t.r);
  if (!r) return { stars: 0, reason: 'off' };
  if (neLatin(text) === r) return { stars: 3, reason: 'romanised' };
  for (const v of neVariants(neTokens(text), neLatin, NE_LEAD_LATIN, NE_TRAIL_LATIN, [r])) if (v === r) return { stars: 3, reason: 'romanised' };
  return { stars: 0, reason: 'off' };
}

export function gradeSpeech(result, t, langId) {
  const r = Array.isArray(result) ? { final: result } : result || {};
  const list = (r.final && r.final.length ? r.final : r.last) || [];
  let best = { stars: 0, reason: 'nothing', heard: String(list[0] || '') };
  const chinese = langId === 'zh' || langId === 'yue';
  for (const x of list) {
    const g = chinese ? gradeSound(x, t, langId) : langId === 'vi' ? gradeVi(x, t) : langId === 'ne' ? gradeNe(x, t) : gradeText(x, t, langId);
    if (g.stars > best.stars || (best.reason === 'nothing' && g.reason !== 'nothing')) best = { ...g, heard: String(x) };
  }
  if (chinese && best.heard) {
    const tb = tables[langId];
    const cs = [...normalise(best.heard, langId)].filter((c) => IDEO.test(c));
    if (cs.length) best.heardSounds = cs.map((c) => ((tb && ((tb.toned && tb.toned.get(c)) || tb.chars.get(c))) || [c]).join('/')).join(' ');
    const seq = best.targetSeq || soundTargets(t, langId)[0];
    if (seq) best.targetSounds = seq.map((a) => a.join('/')).join(' ');
  }
  delete best.heardSeq;
  delete best.targetSeq;
  delete best.carrier;
  return { stars: best.stars, reason: best.reason, heard: best.heard, ...(best.heardSounds ? { heardSounds: best.heardSounds } : {}), ...(best.targetSounds ? { targetSounds: best.targetSounds } : {}) };
}
