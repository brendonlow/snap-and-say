// Speech-grading benchmark: which Whisper model/dtype grades `say`-synthesised words best, fast enough, on this Mac.
//
//   node test/speech-bench.mjs                 print the table from cached results (runs nothing new)
//   node test/speech-bench.mjs --run           run every missing candidate (one child process each, so RAM is clean)
//   node test/speech-bench.mjs --run --only whisper-small   only configs whose key contains the text
//   node test/speech-bench.mjs --run --limit 100   screen: 100 words each of zh, yue, en (main voice only, no variants)
//   node test/speech-bench.mjs --one <model> <encoder-dtype> <decoder-dtype> [--limit N]   (internal)
//
// Audio is synthesised with macOS `say` (voices in test/speech-synth.mjs) into test/speech/ (gitignored); per-clip
// transcripts are cached in test/speech/results/ so tables can be rebuilt (and false-accept re-scored) without inference.
// Synthetic adult voices are much easier than a 4-year-old: treat every number here as an upper bound.
import { spawn } from 'node:child_process';
import { readFile, writeFile, mkdir, stat, readdir, rename } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createGrader, parseWav, trimAndCheck, gradeTexts, loadReadings } from '../server/grader.mjs';
import { synthWav, withLeadAndNoise, VOICES, SPEECH_DIR } from './speech-synth.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const RESULTS = path.join(SPEECH_DIR, 'results');
const vocab = JSON.parse(await readFile(path.join(ROOT, 'data', 'vocab.json'), 'utf8'));

// model, encoder dtype, decoder dtype. `q8` maps to the *_quantized.onnx files.
export const CANDIDATES = [
  ['onnx-community/whisper-medium-ONNX', 'fp32', 'q4f16'],
  ['onnx-community/whisper-medium-ONNX', 'fp16', 'q4f16'],
  ['onnx-community/whisper-large-v3-turbo', 'fp16', 'q4f16'],
  ['onnx-community/whisper-small', 'fp32', 'q8'],
  ['onnx-community/whisper-base', 'fp32', 'q8'],
];
const SUFFIX = { fp32: '', fp16: '_fp16', q8: '_quantized', int8: '_int8', uint8: '_uint8', q4: '_q4', q4f16: '_q4f16', bnb4: '_bnb4' };
const keyOf = (m, e, d) => `${m.split('/').pop()}__${e}-${d}`;

// ---- clip set ----
// Sized so one candidate finishes in under an hour on a shared Mac (the encoder alone is 2-3 s per clip for the big models).
// zh, yue, en: every second word (158) with the first voice, 40 words with each further voice, and two 30-word variants
// (faster speech; 0.5 s lead-in silence plus low white noise). es, fr, ja, ko, it: 40 words per voice. The subsets are
// every fifth word, so they span all 15 categories. `--limit N` is the screening mode: zh, yue, en only, N words, first voice.
const SAMPLE = vocab.words.filter((_, i) => i % 5 === 0);
const BIG = ['zh', 'yue', 'en'];
function clipPlan(limit) {
  const plan = []; // { id, lang, voice, variant, word, rate?, noisy? }
  for (const lang of limit ? BIG : Object.keys(VOICES)) {
    const big = BIG.includes(lang);
    const main = limit ? vocab.words.filter((_, i) => i % Math.max(1, Math.floor(316 / limit)) === 0).slice(0, limit)
      : (big ? vocab.words.filter((_, i) => i % 2 === 0) : SAMPLE.slice(0, 40));
    VOICES[lang].slice(0, limit ? 1 : 9).forEach((voice, vi) => {
      for (const word of (vi === 0 ? main : SAMPLE.slice(0, 40))) plan.push({ lang, voice, variant: 'clean', word });
    });
    if (!limit && big) {
      for (const word of SAMPLE.slice(0, 30)) {
        plan.push({ lang, voice: VOICES[lang][0], variant: 'fast', word, rate: 270 });
        plan.push({ lang, voice: VOICES[lang][0], variant: 'noisy', word, noisy: true });
      }
    }
  }
  for (const c of plan) c.id = `${c.lang}|${c.voice}|${c.variant}|${c.word.id}`;
  return plan;
}

async function clipSamples(c) {
  const buf = await synthWav(c.word.t[c.lang].w, c.voice, { rate: c.rate });
  try { return trimAndCheck(parseWav(c.noisy ? withLeadAndNoise(buf, c.word.id.length * 7919) : buf)); } catch (e) {
    if (e.status === 400) return { silent: true, samples: null }; // the server would answer 400 "too short": counts as not graded (0 stars)
    throw e;
  }
}

// ---- running one config ----
async function runOne(model, enc, dec, limit) {
  await loadReadings();
  await mkdir(RESULTS, { recursive: true });
  const key = keyOf(model, enc, dec) + (limit ? `__n${limit}` : '');
  const file = path.join(RESULTS, `${key}.json`);
  let res = { model, enc, dec, limit: limit || 0, clips: {} };
  try { res = JSON.parse(await readFile(file, 'utf8')); } catch { /* fresh */ }
  const plan = clipPlan(limit).filter((c) => !res.clips[c.id]);
  if (!plan.length) { console.log(`${key}: complete`); return; }
  console.log(`${key}: ${plan.length} clips to run`);
  const clips = plan.length; // synthesise first so `say` load never overlaps timing
  for (const c of plan) await synthWav(c.word.t[c.lang].w, c.voice, { rate: c.rate });
  if (!global.gc) { /* rss is read as-is */ }
  const rss0 = process.memoryUsage().rss;
  const g = await createGrader({ model, dtype: { encoder_model: enc, decoder_model_merged: dec } });
  res.loadMs = Math.round(g.loadMs);
  res.hasYue = g.hasYue;
  res.loadAvg = (await import('node:os')).loadavg()[0];
  let done = 0, lastSave = Date.now();
  for (const c of plan) {
    const { silent, samples } = await clipSamples(c);
    let texts = [], ms = 0;
    if (!silent) ({ texts, ms } = await g.transcribe(samples, c.lang));
    res.clips[c.id] = { texts, ms: Math.round(ms), silent };
    res.rssMB = Math.round((process.memoryUsage().rss - rss0) / 1048576);
    if (++done % 25 === 0 || Date.now() - lastSave > 60000) {
      await writeFile(file + '.tmp', JSON.stringify(res)); await rename(file + '.tmp', file); lastSave = Date.now();
      console.log(`  ${done}/${clips}  last ${Math.round(ms)} ms`);
    }
  }
  res.diskMB = await diskMB(model, enc, dec);
  await writeFile(file + '.tmp', JSON.stringify(res)); await rename(file + '.tmp', file);
  console.log(`${key}: done`);
}

async function diskMB(model, enc, dec) {
  const dir = path.join(ROOT, '.models', model, 'onnx');
  let total = 0;
  for (const f of await readdir(dir).catch(() => [])) {
    if (f.startsWith('.') || f.includes('.tmp.')) continue;
    const e = `encoder_model${SUFFIX[enc]}.onnx`, d = `decoder_model_merged${SUFFIX[dec]}.onnx`;
    if (f === e || f === `${e}_data` || f === d || f === `${d}_data`) total += (await stat(path.join(dir, f))).size;
  }
  return Math.round(total / 1048576);
}

// ---- report ----
const pct = (n, d) => (d ? `${(100 * n / d).toFixed(1)}%` : '-');
const quantile = (a, q) => { const s = [...a].sort((x, y) => x - y); return s.length ? s[Math.min(s.length - 1, Math.floor(q * s.length))] : 0; };
function rng(seed) { let s = seed >>> 0; return () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 4294967296; }; }

function summarise(res) {
  const byId = new Map(vocab.words.map((w) => [w.id, w]));
  const rand = rng(12345);
  const rows = {}; // lang -> {n, s3, s2, s1, s0, fa, faN}
  const ms = [];
  const variants = {}; // variant -> lang -> {n, s3}
  for (const [id, r] of Object.entries(res.clips)) {
    const [lang, , variant, wordId] = id.split('|');
    const word = byId.get(wordId);
    const t = word.t[lang];
    const g = gradeTexts(r.texts, t, lang);
    if (variant !== 'clean') {
      const v = ((variants[variant] ??= {})[lang] ??= { n: 0, s3: 0 });
      v.n++; if (g.stars === 3) v.s3++;
      continue;
    }
    const row = (rows[lang] ??= { n: 0, s3: 0, s2: 0, s1: 0, s0: 0, fa: 0, faN: 0 });
    row.n++;
    if (g.stars === 3) row.s3++;
    if (g.stars >= 2) row.s2++;
    if (g.stars === 1) row.s1++;
    if (g.stars === 0) row.s0++;
    if (!r.silent) ms.push(r.ms);
    // false accept: this clip's transcript against a random target from another category
    const others = vocab.words.filter((w) => w.category !== word.category);
    for (let k = 0; k < 3; k++) { // three random wrong targets per clip, same language
      const other = others[Math.floor(rand() * others.length)];
      const wrong = gradeTexts(r.texts, other.t[lang], lang);
      row.faN++; if (wrong.stars >= 2) row.fa++;
    }
  }
  const warm = ms.slice(3); // drop the first three (graph warm-up)
  return { rows, variants, median: Math.round(quantile(warm, 0.5)), p95: Math.round(quantile(warm, 0.95)), n: ms.length };
}

async function report() {
  let files = [];
  try { files = (await readdir(RESULTS)).filter((f) => f.endsWith('.json')).sort(); } catch { /* none */ }
  const out = [];
  out.push('| model | enc/dec dtype | MB | clips | zh 3★ | yue 3★ | en 3★ | zh ≥2★ | yue ≥2★ | en ≥2★ | zh 1★ | yue 1★ | en 1★ | false-accept zh/yue/en | median ms | p95 ms | load s | RAM MB |');
  out.push('|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|');
  const extra = [];
  for (const f of files) {
    const res = JSON.parse(await readFile(path.join(RESULTS, f), 'utf8'));
    if (!res.model) continue;
    const s = summarise(res);
    const r = (l) => s.rows[l] || { n: 0, s3: 0, s2: 0, s1: 0, fa: 0, faN: 0 };
    const name = res.model.split('/').pop() + (res.limit ? ` (screen n=${res.limit})` : '');
    out.push(`| ${name} | ${res.enc}/${res.dec} | ${res.diskMB ?? '?'} | ${Object.keys(res.clips).length} | `
      + ['zh', 'yue', 'en'].map((l) => pct(r(l).s3, r(l).n)).join(' | ') + ' | '
      + ['zh', 'yue', 'en'].map((l) => pct(r(l).s2, r(l).n)).join(' | ') + ' | '
      + ['zh', 'yue', 'en'].map((l) => pct(r(l).s1, r(l).n)).join(' | ') + ' | '
      + ['zh', 'yue', 'en'].map((l) => pct(r(l).fa, r(l).faN)).join(' / ') + ` | ${s.median} | ${s.p95} | ${((res.loadMs || 0) / 1000).toFixed(1)} | ${res.rssMB ?? '?'} |`);
    const others = ['es', 'fr', 'ja', 'ko', 'it'].filter((l) => s.rows[l]).map((l) => `${l} ${pct(r(l).s3, r(l).n)}/${pct(r(l).s2, r(l).n)}`);
    const vars = Object.entries(s.variants).map(([v, byLang]) => `${v}: ` + Object.entries(byLang).map(([l, x]) => `${l} ${pct(x.s3, x.n)}`).join(' ')).join('; ');
    extra.push(`- ${name} ${res.enc}/${res.dec}: other languages (3★/≥2★) ${others.join(', ') || 'n/a'}; variants (3★) ${vars || 'n/a'}; load avg at start ${res.loadAvg?.toFixed(1) ?? '?'}`);
  }
  console.log(out.join('\n'));
  console.log('\n' + extra.join('\n'));
}

// ---- main ----
const args = process.argv.slice(2);
const opt = (name) => { const i = args.indexOf(name); return i < 0 ? null : args[i + 1]; };
const limit = Number(opt('--limit')) || 0;
if (args[0] === '--one') {
  await runOne(args[1], args[2], args[3], limit);
} else if (args.includes('--run')) {
  const only = opt('--only');
  for (const [m, e, d] of CANDIDATES) {
    if (only && !keyOf(m, e, d).includes(only)) continue;
    await new Promise((resolve) => {
      const p = spawn(process.execPath, [fileURLToPath(import.meta.url), '--one', m, e, d, ...(limit ? ['--limit', String(limit)] : [])], { stdio: 'inherit' });
      p.on('close', resolve);
    });
  }
  await report();
} else {
  await report();
}
