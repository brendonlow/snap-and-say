#!/usr/bin/env node
// Merges finished translation files into data/vocab.json.
//
//   node tools/merge-lang.mjs <lang.json> [more.json ...] [--vocab path/to/vocab.json]
//
// Each lang file: { language: {id,name,native,bcp47,flag}, phrases: {...}, categories: {id: {w,r?}}, colours: {id: {w,r?,alt?}},
//                   words: {id: {w,r?,a?,alt?}} }
// Adds the language to `languages` (appended after the existing ones, in the order given), its block to `phrases`, and
// t.<id> to every category, colour and word. Re-running replaces that language's data in place. Every file is checked first:
// a missing or extra id, or a malformed entry, stops the run with a list of problems and nothing is written.
// The file is written back exactly as it is formatted today (JSON.stringify, 2 spaces, trailing newline), so the diff is additions only.
// Run `node tools/check-vocab.mjs` afterwards.
import { readFileSync, writeFileSync, renameSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
let vocabPath = resolve(here, '..', 'data', 'vocab.json');
const files = [];
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--vocab') vocabPath = resolve(args[++i] || '');
  else files.push(resolve(args[i]));
}
if (!files.length) {
  console.error('Usage: node tools/merge-lang.mjs <lang.json> [more.json ...] [--vocab path/to/vocab.json]');
  process.exit(2);
}

const problems = [];
const bad = (m) => problems.push(m);
const isStr = (s) => typeof s === 'string' && s.trim().length > 0;
const isObj = (o) => o && typeof o === 'object' && !Array.isArray(o);

const vocabText = readFileSync(vocabPath, 'utf8');
const vocab = JSON.parse(vocabText);
if (JSON.stringify(vocab, null, 2) + '\n' !== vocabText) {
  console.error(`FAIL: ${vocabPath} is not formatted as JSON.stringify(x, null, 2) + newline, so the merge could not keep the diff to additions only. Nothing changed.`);
  process.exit(1);
}

const PHRASE_KEYS = ['itIs', 'yourTurn', 'find', 'findColour', 'praise', 'tryAgain'];
const checkPhraseBlock = (label, p, isRom) => {
  if (!isObj(p)) return bad(`${label}: missing`);
  for (const k of PHRASE_KEYS) {
    if (k === 'praise') { if (!Array.isArray(p.praise) || p.praise.length !== 3 || !p.praise.every(isStr)) bad(`${label}.praise must be 3 non-empty strings`); } else if (!isStr(p[k])) bad(`${label}.${k} missing`);
  }
  for (const k of Object.keys(p)) if (!PHRASE_KEYS.includes(k) && !(k === 'r' && !isRom)) bad(`${label}: unknown field ${k}`);
};

// Entry fields, in the order they are written.
const ENTRY_KEYS = ['w', 'r', 'a', 'alt'];
const checkEntry = (label, e) => {
  if (!isObj(e)) return bad(`${label}: not an object`);
  if (!isStr(e.w)) bad(`${label}.w missing`);
  if (e.r !== undefined && !isStr(e.r)) bad(`${label}.r must be a non-empty string`);
  if (e.a !== undefined && !isStr(e.a)) bad(`${label}.a must be a non-empty string`);
  if (e.alt !== undefined && (!Array.isArray(e.alt) || !e.alt.every(isStr))) bad(`${label}.alt must be an array of non-empty strings`);
  for (const k of Object.keys(e)) if (!ENTRY_KEYS.includes(k)) bad(`${label}: unknown field ${k}`);
};
const ordered = (e) => Object.fromEntries(ENTRY_KEYS.filter((k) => e[k] !== undefined).map((k) => [k, e[k]]));

// Both id lists must match exactly.
const sameIds = (label, have, want) => {
  const h = new Set(have);
  const w = new Set(want);
  const missing = want.filter((x) => !h.has(x));
  const extra = have.filter((x) => !w.has(x));
  if (missing.length) bad(`${label}: missing ${missing.length} id(s): ${missing.slice(0, 12).join(', ')}${missing.length > 12 ? ', ...' : ''}`);
  if (extra.length) bad(`${label}: ${extra.length} unknown id(s): ${extra.slice(0, 12).join(', ')}${extra.length > 12 ? ', ...' : ''}`);
};

const sections = [
  { key: 'categories', items: vocab.categories },
  { key: 'colours', items: vocab.colours },
  { key: 'words', items: vocab.words },
];

const langs = [];
for (const file of files) {
  let d;
  try { d = JSON.parse(readFileSync(file, 'utf8')); } catch (e) { bad(`${file}: cannot read/parse: ${e.message}`); continue; }
  const tag = isObj(d?.language) && isStr(d.language.id) ? d.language.id : file;
  const L = (m) => `${tag}: ${m}`;
  if (!isObj(d.language)) { bad(L('language block missing')); continue; }
  for (const k of ['id', 'name', 'native', 'bcp47', 'flag']) if (!isStr(d.language[k])) bad(L(`language.${k} missing`));
  if (isStr(d.language.id) && !/^[a-z]{2,3}$/.test(d.language.id)) bad(L(`language.id "${d.language.id}" must be a 2-3 letter code`));
  if (langs.some((x) => x.language.id === d.language.id)) bad(L('given twice'));

  checkPhraseBlock(L('phrases'), d.phrases, false);
  if (isObj(d.phrases) && d.phrases.r !== undefined) checkPhraseBlock(L('phrases.r'), d.phrases.r, true);

  for (const { key, items } of sections) {
    const block = d[key];
    if (!isObj(block)) { bad(L(`${key} missing`)); continue; }
    sameIds(L(key), Object.keys(block), items.map((x) => x.id));
    for (const [id, e] of Object.entries(block)) checkEntry(L(`${key}.${id}`), e);
  }
  for (const k of Object.keys(d)) if (!['language', 'phrases', 'categories', 'colours', 'words'].includes(k)) bad(L(`unknown top-level field ${k}`));
  langs.push(d);
}

if (problems.length) {
  console.error(`FAIL: ${problems.length} problem(s). Nothing changed.`);
  for (const p of problems.slice(0, 80)) console.error(' - ' + p);
  if (problems.length > 80) console.error(` ... and ${problems.length - 80} more`);
  process.exit(1);
}

// ---- apply (in memory), then write once ----
for (const d of langs) {
  const id = d.language.id;
  const lang = { id, name: d.language.name, native: d.language.native, bcp47: d.language.bcp47, flag: d.language.flag };
  const at = vocab.languages.findIndex((l) => l.id === id);
  if (at >= 0) vocab.languages[at] = lang; else vocab.languages.push(lang);

  const p = d.phrases;
  const block = Object.fromEntries(PHRASE_KEYS.map((k) => [k, p[k]]));
  if (p.r) block.r = Object.fromEntries(PHRASE_KEYS.map((k) => [k, p.r[k]]));
  vocab.phrases[id] = block; // keeps its place when it already exists

  for (const { key, items } of sections) for (const item of items) item.t[id] = ordered(d[key][item.id]);
}

const tmp = vocabPath + '.merge-tmp';
writeFileSync(tmp, JSON.stringify(vocab, null, 2) + '\n');
renameSync(tmp, vocabPath);
console.log(`OK: merged ${langs.map((d) => d.language.id).join(', ')} into ${vocabPath} (${vocab.categories.length} categories, ${vocab.colours.length} colours, ${vocab.words.length} words; ${vocab.languages.length} languages now)`);
