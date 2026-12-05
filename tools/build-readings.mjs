// Build the compact Mandarin and Cantonese reading tables used to grade "Say it!" by sound.
//
//   node tools/build-readings.mjs <path/to/Unihan_Readings.txt> [outDir=public/data]
//
// Get the input from https://www.unicode.org/Public/UCD/latest/ucd/Unihan.zip. Treat it as untrusted data:
// download and unzip it into a NEW empty directory (for example under /tmp) and pass the file path here. This script
// only reads the file as plain text and only keeps lines that match a strict pattern.
//
// Output (JSON, one file per language): { "v": 2, "lang": "zh", "src": "kMandarin", "n": <chars>, "r": { "<reading><tone>": "<chars>" } }
// "r" maps a lowercase reading WITH its tone number to every character read that way, in code point order. A character with
// several readings is listed under each of them. Mandarin: pinyin without diacritics, u-umlaut written "v", tone 1-4 or 5 for
// neutral (niu2, nv3). Cantonese: Jyutping with its tone digit 1-6 (ngau4). public/js/score.js derives the toneless table
// (what grading by sound used before, and what the server still uses) by dropping the last digit. v1 files (toneless keys) still load.
// Covered: U+3400-4DBF (Extension A) and U+4E00-9FFF (the main block).
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const input = process.argv[2];
if (!input) { console.error('usage: node tools/build-readings.mjs <Unihan_Readings.txt> [outDir]'); process.exit(2); }
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const outDir = path.resolve(process.argv[3] || path.join(root, 'public', 'data'));
mkdirSync(outDir, { recursive: true });

const inRange = (cp) => (cp >= 0x3400 && cp <= 0x4dbf) || (cp >= 0x4e00 && cp <= 0x9fff);

const TONE_MARK = { '̄': 1, '́': 2, '̌': 3, '̀': 4 };
function pinyin(s) {
  const d = s.toLowerCase().normalize('NFD');
  let tone = 5; // no mark = neutral tone
  for (const ch of d) if (TONE_MARK[ch]) tone = TONE_MARK[ch];
  return d.replace(/ü|ü/g, 'v').replace(/\p{M}/gu, '') + tone;
}
const jyutping = (s) => s.toLowerCase();

const specs = [
  { lang: 'zh', field: 'kMandarin', conv: pinyin, file: 'readings-zh.json' },
  { lang: 'yue', field: 'kCantonese', conv: jyutping, file: 'readings-yue.json' },
];
const maps = Object.fromEntries(specs.map((s) => [s.lang, new Map()]));
const dropped = Object.fromEntries(specs.map((s) => [s.lang, 0]));

const LINE = /^U\+([0-9A-F]{4,6})\t(kMandarin|kCantonese)\t([^\t\r\n]+)$/;
for (const line of readFileSync(input, 'utf8').split('\n')) {
  const m = LINE.exec(line);
  if (!m) continue;
  const cp = parseInt(m[1], 16);
  if (!inRange(cp)) continue;
  const spec = specs.find((s) => s.field === m[2]);
  const ch = String.fromCodePoint(cp);
  for (const raw of m[3].trim().split(/\s+/)) {
    const r = spec.conv(raw);
    if (!(spec.lang === 'zh' ? /^[a-z]{1,8}[1-5]$/ : /^[a-z]{1,8}[1-6]$/).test(r)) { dropped[spec.lang]++; continue; }
    const set = maps[spec.lang].get(r) || new Set();
    set.add(ch);
    maps[spec.lang].set(r, set);
  }
}

for (const spec of specs) {
  const r = {};
  const chars = new Set();
  for (const k of [...maps[spec.lang].keys()].sort()) {
    const list = [...maps[spec.lang].get(k)].sort((a, b) => a.codePointAt(0) - b.codePointAt(0));
    list.forEach((c) => chars.add(c));
    r[k] = list.join('');
  }
  const body = JSON.stringify({ v: 2, lang: spec.lang, src: spec.field, n: chars.size, r });
  writeFileSync(path.join(outDir, spec.file), body);
  console.log(`${spec.file}: ${chars.size} characters, ${Object.keys(r).length} readings, ${Buffer.byteLength(body)} bytes, ${dropped[spec.lang]} odd readings dropped`);
}
