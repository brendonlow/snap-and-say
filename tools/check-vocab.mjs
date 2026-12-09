#!/usr/bin/env node
// Validates data/vocab.json against the Snap & Say contract.
// Usage: node tools/check-vocab.mjs [path/to/vocab.json]
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const file = process.argv[2] ? resolve(process.argv[2]) : resolve(here, '..', 'data', 'vocab.json');

const LANGS = ['yue', 'zh', 'en', 'es', 'fr', 'ja', 'ko', 'it', 'vi', 'ne'];
const NEEDS_R = new Set(['yue', 'zh', 'ja', 'ko', 'ne']);
// en and vi share the optional `a` field (the form used inside a sentence: "a dog", "con chó"; phrase() fills {a} with it, else with w) and have no r
const HAS_A = new Set(['en', 'vi']);
const BCP47 = { yue: 'zh-HK', zh: 'zh-CN', en: 'en-AU', es: 'es-ES', fr: 'fr-FR', ja: 'ja-JP', ko: 'ko-KR', it: 'it-IT', vi: 'vi-VN', ne: 'ne-NP' };
// Nepali: w / alt in Devanagari (U+0900-U+097F) plus space and hyphen; r is plain lowercase ASCII romanisation
const NE_DEV = /^[\u0900-\u097F \-]+$/;
const NE_ROM = /^[a-z]+(?:[ '\-][a-z]+)*$/;
// Jyutping: one syllable = initial? + final + tone 1-6 (stop finals p/t/k never take 4 or 5; tone 2 is the colloquial changed tone, e.g. dip2)
const JP_INIT = '(?:ng|gw|kw|b|p|m|f|d|t|n|l|g|k|h|w|z|c|s|j)?';
const JP_FINALS = ['aai', 'aau', 'aam', 'aan', 'aang', 'aap', 'aat', 'aak', 'aa', 'ai', 'au', 'am', 'an', 'ang', 'ap', 'at', 'ak', 'a',
  'ei', 'eng', 'ek', 'eu', 'em', 'ep', 'e', 'iu', 'im', 'in', 'ing', 'ip', 'it', 'ik', 'i',
  'oi', 'ou', 'on', 'ong', 'ot', 'ok', 'o', 'ui', 'un', 'ung', 'ut', 'uk', 'u',
  'oeng', 'oek', 'oe', 'eoi', 'eon', 'eot', 'yun', 'yut', 'yu'];
const JP_SYL = new RegExp(`^(?:${JP_INIT}(?:${JP_FINALS.join('|')})[1-6]|m[1-6]|ng[1-6])$`);
const JP_STOP = /(?:p|t|k)[1-6]$/;
const badJyutping = (r) => {
  if (typeof r !== 'string' || r !== r.trim() || /\s{2}/.test(r)) return 'bad spacing';
  for (const syl of r.split(' ')) {
    if (!JP_SYL.test(syl)) return `invalid syllable "${syl}"`;
    if (JP_STOP.test(syl) && !/[1236]$/.test(syl)) return `stop-final syllable "${syl}" must have tone 1, 2, 3 or 6`;
  }
  return null;
};
// yue w may contain Latin letters only for entries genuinely written that way
const YUE_LATIN_OK = new Set(['T恤']);
const KEBAB = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const COLOUR_IDS = ['red', 'orange', 'yellow', 'green', 'blue', 'purple', 'pink', 'brown', 'black', 'white', 'grey'];
const errors = [];
const err = (m) => errors.push(m);
const isStr = (s) => typeof s === 'string' && s.trim().length > 0;

let data;
try {
  data = JSON.parse(readFileSync(file, 'utf8'));
} catch (e) {
  console.error(`FAIL: cannot read/parse ${file}: ${e.message}`);
  process.exit(1);
}

if (data.version !== 1) err('version must be 1');

// languages
if (!Array.isArray(data.languages)) err('languages must be an array');
else {
  const ids = data.languages.map((l) => l.id);
  if (ids.join(',') !== LANGS.join(','))
    err(`language ids must be exactly ${LANGS.join(',')} in that order (got ${ids.join(',')})`);
  for (const l of data.languages) {
    for (const k of ['id', 'name', 'native', 'bcp47', 'flag']) if (!isStr(l[k])) err(`language ${l.id}: missing ${k}`);
    if (BCP47[l.id] && l.bcp47 !== BCP47[l.id]) err(`language ${l.id}: bcp47 should be ${BCP47[l.id]}`);
  }
}

const checkT = (label, t, { isWord = false } = {}) => {
  if (!t || typeof t !== 'object') return err(`${label}: missing t`);
  for (const l of LANGS) {
    const x = t[l];
    if (!x) { err(`${label}: missing t.${l}`); continue; }
    if (!isStr(x.w)) err(`${label}: t.${l}.w missing`);
    if (NEEDS_R.has(l) && !isStr(x.r)) err(`${label}: t.${l}.r missing`);
    if (l === 'yue') {
      if (isStr(x.r)) { const b = badJyutping(x.r); if (b) err(`${label}: t.yue.r "${x.r}": ${b}`); }
      if (isStr(x.w) && /[A-Za-z]/.test(x.w) && !YUE_LATIN_OK.has(x.w)) err(`${label}: t.yue.w "${x.w}" contains Latin letters`);
    }
    if (l === 'en') {
      if (x.r !== undefined) err(`${label}: t.en must not have r`);
      if (isWord && !isStr(x.a)) err(`${label}: t.en.a missing`);
      if (x.a !== undefined && !isStr(x.a)) err(`${label}: t.en.a must be a non-empty string`);
    }
    if (l === 'vi') {
      if (x.r !== undefined) err(`${label}: t.vi must not have r`);
      if (x.a !== undefined && !isStr(x.a)) err(`${label}: t.vi.a must be a non-empty string`);
      for (const [k, v] of [['w', x.w], ['a', x.a], ...(Array.isArray(x.alt) ? x.alt.map((a) => ['alt', a]) : [])]) {
        if (typeof v === 'string' && v !== v.normalize('NFC')) err(`${label}: t.vi.${k} "${v}" is not NFC-normalised`);
      }
    }
    if (l === 'ne') {
      if (isStr(x.w) && !NE_DEV.test(x.w)) err(`${label}: t.ne.w "${x.w}" must be Devanagari (U+0900-U+097F, space, hyphen)`);
      if (Array.isArray(x.alt)) for (const a of x.alt) if (isStr(a) && !NE_DEV.test(a)) err(`${label}: t.ne.alt "${a}" must be Devanagari (U+0900-U+097F, space, hyphen)`);
      if (isStr(x.r) && !NE_ROM.test(x.r)) err(`${label}: t.ne.r "${x.r}" must be plain lowercase ASCII (letters, single spaces, hyphens)`);
    }
    if (x.alt !== undefined && (!Array.isArray(x.alt) || !x.alt.every(isStr))) err(`${label}: t.${l}.alt must be an array of strings`);
    const allowed = HAS_A.has(l) ? ['w', 'a', 'alt'] : ['w', 'r', 'alt'];
    for (const k of Object.keys(x)) if (!allowed.includes(k)) err(`${label}: t.${l} has unknown field ${k}`);
  }
  for (const k of Object.keys(t)) if (!LANGS.includes(k)) err(`${label}: unknown language ${k} in t`);
};

// phrases
const ph = data.phrases || {};
for (const l of LANGS) {
  const p = ph[l];
  if (!p) { err(`phrases.${l} missing`); continue; }
  if (HAS_A.has(l)) {
    for (const k of ['itIs', 'find']) if (!isStr(p[k]) || !(p[k].includes('{w}') || p[k].includes('{a}'))) err(`phrases.${l}.${k} must contain {w} or {a}`);
    if (!isStr(p.yourTurn) || !p.yourTurn.includes('{w}')) err(`phrases.${l}.yourTurn must contain {w}`);
    if (p.r !== undefined) err(`phrases.${l} must not have r`);
  } else {
    for (const k of ['itIs', 'yourTurn', 'find']) {
      if (!isStr(p[k]) || !p[k].includes('{w}')) err(`phrases.${l}.${k} must contain {w}`);
    }
  }
  if (!isStr(p.findColour) || !p.findColour.includes('{c}')) err(`phrases.${l}.findColour must contain {c}`);
  if (!Array.isArray(p.praise) || p.praise.length !== 3 || !p.praise.every(isStr)) err(`phrases.${l}.praise must be 3 strings`);
  if (!isStr(p.tryAgain)) err(`phrases.${l}.tryAgain missing`);
  if (NEEDS_R.has(l)) {
    const r = p.r;
    if (!r) err(`phrases.${l}.r missing`);
    else {
      for (const k of ['itIs', 'yourTurn', 'find']) if (!isStr(r[k]) || !r[k].includes('{w}')) err(`phrases.${l}.r.${k} must contain {w}`);
      if (!isStr(r.findColour) || !r.findColour.includes('{c}')) err(`phrases.${l}.r.findColour must contain {c}`);
      if (!Array.isArray(r.praise) || r.praise.length !== 3) err(`phrases.${l}.r.praise must be 3 strings`);
      if (!isStr(r.tryAgain)) err(`phrases.${l}.r.tryAgain missing`);
    }
  }
}

// categories
const catIds = new Set();
if (!Array.isArray(data.categories) || !data.categories.length) err('categories missing');
else for (const c of data.categories) {
  if (!KEBAB.test(c.id || '')) err(`category id not kebab-case: ${c.id}`);
  if (catIds.has(c.id)) err(`duplicate category id ${c.id}`);
  catIds.add(c.id);
  if (!isStr(c.en)) err(`category ${c.id}: en missing`);
  if (!isStr(c.emoji)) err(`category ${c.id}: emoji missing`);
  checkT(`category ${c.id}`, c.t);
}

// colours
if (!Array.isArray(data.colours) || data.colours.length !== 11) err(`colours must have 11 entries (got ${data.colours?.length})`);
else {
  const ids = data.colours.map((c) => c.id);
  if (!COLOUR_IDS.every((c) => ids.includes(c))) err(`colour ids must be ${COLOUR_IDS.join(',')}`);
  for (const c of data.colours) {
    if (!/^#[0-9A-Fa-f]{6}$/.test(c.hex || '')) err(`colour ${c.id}: bad hex`);
    if (!isStr(c.en)) err(`colour ${c.id}: en missing`);
    checkT(`colour ${c.id}`, c.t);
  }
}

// words
const words = Array.isArray(data.words) ? data.words : [];
if (!words.length) err('words missing');
const ids = new Set();
const ens = new Set();
const promptOwner = new Map();
const perCat = {};
for (const w of words) {
  const L = `word ${w.id}`;
  if (!KEBAB.test(w.id || '')) err(`${L}: id not kebab-case`);
  if (ids.has(w.id)) err(`${L}: duplicate id`);
  ids.add(w.id);
  if (!isStr(w.en)) err(`${L}: en missing`);
  else {
    const k = w.en.trim().toLowerCase();
    if (ens.has(k)) err(`${L}: duplicate en "${w.en}"`);
    ens.add(k);
  }
  if (!isStr(w.emoji)) err(`${L}: emoji missing`);
  if (!catIds.has(w.category)) err(`${L}: unknown category ${w.category}`);
  perCat[w.category] = (perCat[w.category] || 0) + 1;
  if (!Array.isArray(w.where) || !w.where.length || !w.where.every((x) => x === 'indoor' || x === 'outdoor')) err(`${L}: where must be a non-empty subset of indoor/outdoor`);
  if (!Array.isArray(w.prompts) || w.prompts.length < 1 || w.prompts.length > 3 || !w.prompts.every(isStr)) err(`${L}: prompts must be 1-3 strings`);
  else for (const p of w.prompts) {
    const k = p.trim().toLowerCase();
    if (/^(a|an|the) /.test(k)) err(`${L}: prompt "${p}" starts with an article`);
    if (promptOwner.has(k) && promptOwner.get(k) !== w.id) err(`${L}: prompt "${p}" also used by ${promptOwner.get(k)}`);
    promptOwner.set(k, w.id);
  }
  checkT(L, w.t, { isWord: true });
}
for (const c of catIds) if ((perCat[c] || 0) < 8) err(`category ${c} has only ${perCat[c] || 0} words (need >= 8)`);

if (errors.length) {
  console.error(`FAIL: ${errors.length} problem(s) in ${file}`);
  for (const e of errors.slice(0, 80)) console.error(' - ' + e);
  if (errors.length > 80) console.error(` ... and ${errors.length - 80} more`);
  process.exit(1);
}

const counts = [...catIds].map((c) => `${c}=${perCat[c]}`).join(', ');
console.log(`OK: ${words.length} words, ${data.categories.length} categories, ${data.colours.length} colours, ${data.languages.length} languages`);
console.log(`Per category: ${counts}`);
