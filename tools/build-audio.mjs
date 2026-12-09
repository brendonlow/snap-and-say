// Pre-generates the Nepali voice clips (public/audio/ne/*.m4a + index.json) so Nepali is spoken the same on every device,
// whether or not the device has a Nepali text-to-speech voice. public/js/speech.js plays a clip when the exact text is in
// the index and falls back to the device voice otherwise.
//
//   node tools/build-audio.mjs                       # read the Nepali text from data/vocab.json (needs the `ne` language there)
//   node tools/build-audio.mjs --from path/ne.json   # or from a standalone file {phrases, categories, colours, words}
//   node tools/build-audio.mjs --force               # regenerate every clip (otherwise only missing ones are made)
//
// Needs (nothing here is installed by the app; the repo does not contain them):
//   - a Python venv with `pip install piper-tts`            --venv   or env SNAPSAY_TTS_VENV   (default .tts/venv, then ../.context/tts-venv)
//   - the Piper voice files <model>.onnx and <model>.onnx.json   --models or env SNAPSAY_TTS_MODELS (default .tts/models, then ../.context/tts-models)
//   - macOS `afconvert` (built in) to encode AAC
// Other flags: --model --speaker --length-scale --bitrate (default 28000) --max-mb (default 10; 0 = no limit) --out <dir> --dry-run
//
// What is spoken is derived exactly like public/js/state.js phrase()/say()/sayWord() build it, so the index keys are
// byte-identical to the strings speak() receives. Clips are content-addressed: <first 16 hex of sha1(voice settings + text)>.m4a.
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const LANG = 'ne';
const BCP47 = 'ne-NP';
const die = (msg) => { console.error('\nbuild-audio: ' + msg + '\n'); process.exit(1); };

// ---- the voice ----------------------------------------------------------------------------------------------------------
const VOICES = {
  'ne_NP-chitwan-medium': {
    dataset: 'OHF-Voice voice-datasets (Nepali, one speaker; https://github.com/OHF-Voice/voice-datasets)',
    licence: 'CC0 1.0 (public domain dedication)',
    attribution: 'Voice: Piper "ne_NP-chitwan-medium" (rhasspy/piper-voices), trained on the OHF-Voice Nepali dataset (CC0).',
  },
  'ne_NP-google-medium': {
    dataset: 'OpenSLR SLR43, "High quality TTS data for Nepali", Copyright 2016-2018 Google LLC (http://www.openslr.org/43/)',
    licence: 'CC-BY-SA-4.0',
    attribution: 'Voice: Piper "ne_NP-google-medium" (rhasspy/piper-voices), trained on OpenSLR SLR43 "High quality TTS data for Nepali", Copyright 2016-2018 Google LLC, licensed CC BY-SA 4.0 (https://creativecommons.org/licenses/by-sa/4.0/). The voice model was fine-tuned from the Piper hifi_tts_92 English base voice (Hi-Fi TTS, reader 92).',
  },
  'ne_NP-google-x_low': {
    dataset: 'OpenSLR 43, Google Nepali TTS corpus (http://www.openslr.org/43/)',
    licence: 'CC-BY-SA-4.0',
    attribution: 'Voice: Piper "ne_NP-google-x_low" (rhasspy/piper-voices), trained on the OpenSLR SLR43 Nepali corpus by Google (CC BY-SA 4.0).',
  },
};
const DEFAULT = { model: 'ne_NP-google-medium', speaker: 3, lengthScale: 1.0 };

// ---- arguments ----------------------------------------------------------------------------------------------------------
const argv = process.argv.slice(2);
const flag = (n) => argv.includes(n);
const opt = (n, d) => { const i = argv.indexOf(n); return i >= 0 && i + 1 < argv.length ? argv[i + 1] : d; };
const FROM = opt('--from');
const FORCE = flag('--force');
const DRY = flag('--dry-run');
const MODEL = opt('--model', process.env.SNAPSAY_TTS_MODEL || DEFAULT.model);
const speakerArg = opt('--speaker', process.env.SNAPSAY_TTS_SPEAKER);
const SPEAKER = speakerArg != null && speakerArg !== '' ? Number(speakerArg) : MODEL === DEFAULT.model ? DEFAULT.speaker : MODEL.includes('chitwan') ? null : 0;
const LENGTH = Number(opt('--length-scale', process.env.SNAPSAY_TTS_LENGTH || DEFAULT.lengthScale));
const BITRATE = Number(opt('--bitrate', 28000));
const MAX_BYTES = Number(opt('--max-mb', 10)) * 1024 * 1024;
const OUT = path.resolve(opt('--out', path.join(ROOT, 'public/audio', LANG)));
const firstExisting = (...c) => c.find((p) => p && fs.existsSync(p));
const VENV = path.resolve(opt('--venv', process.env.SNAPSAY_TTS_VENV || firstExisting(path.join(ROOT, '.tts/venv'), path.join(ROOT, '../.context/tts-venv')) || path.join(ROOT, '.tts/venv')));
const MODELS = path.resolve(opt('--models', process.env.SNAPSAY_TTS_MODELS || firstExisting(path.join(ROOT, '.tts/models'), path.join(ROOT, '../.context/tts-models')) || path.join(ROOT, '.tts/models')));
const voiceInfo = VOICES[MODEL];
if (!voiceInfo) die(`unknown voice "${MODEL}" (known: ${Object.keys(VOICES).join(', ')}); add its licence to VOICES first`);

// ---- 1. the Nepali text -------------------------------------------------------------------------------------------------
const vocab = JSON.parse(fs.readFileSync(path.join(ROOT, 'data/vocab.json'), 'utf8'));
let src;
if (FROM) {
  const j = JSON.parse(fs.readFileSync(path.resolve(FROM), 'utf8'));
  if (!j.phrases || !j.words || !j.colours) die(`${FROM} must have phrases, colours and words`);
  src = {
    phrases: j.phrases,
    words: Object.entries(j.words).map(([id, t]) => ({ id, w: t.w, a: t.a })),
    colours: Object.entries(j.colours).map(([id, t]) => ({ id, w: t.w })),
    source: path.basename(FROM),
  };
  const missing = vocab.words.map((w) => w.id).filter((id) => !(id in j.words));
  if (missing.length) console.warn(`warning: ${missing.length} vocab words have no Nepali yet (they will use the device voice): ${missing.slice(0, 8).join(', ')}${missing.length > 8 ? ', ...' : ''}`);
} else {
  if (!vocab.phrases?.[LANG]) die(`data/vocab.json has no "${LANG}" yet. Merge the Nepali text into it first, or pass --from <ne.json>.`);
  const wt = (item) => (item.t && item.t[LANG]) || { w: item.en };
  src = {
    phrases: vocab.phrases[LANG],
    words: vocab.words.map((w) => ({ id: w.id, ...wt(w) })),
    colours: vocab.colours.map((c) => ({ id: c.id, ...wt(c) })),
    source: 'data/vocab.json',
  };
}
src.words = src.words.filter((w) => w.w && String(w.w).trim());
src.colours = src.colours.filter((c) => c.w && String(c.w).trim());

// Same placeholder filling as state.js phrase() (the plain, non-romanised branch).
const fill = (tpl, word, colour) => (tpl || '')
  .replaceAll('{w}', word ? word.w : '')
  .replaceAll('{a}', word ? word.a || word.w : '')
  .replaceAll('{c}', colour ? colour.w : '');

// Tiers, in priority order. kind -> list of exact spoken strings.
const P = src.phrases;
const tiers = [
  ['words', src.words.map((w) => w.w)], // sayWord(word)
  ['colours', src.colours.map((c) => c.w)],
  ['fixed phrases', [...(P.praise || []), P.tryAgain].filter(Boolean)],
  ['itIs sentences', src.words.map((w) => fill(P.itIs, w))],
  ['yourTurn sentences', src.words.map((w) => fill(P.yourTurn, w))],
  ['find sentences', src.words.map((w) => fill(P.find, w))],
  ['findColour sentences', src.colours.map((c) => fill(P.findColour, null, c))],
];
const wantedByTier = [];
const seen = new Set();
for (const [kind, list] of tiers) {
  const uniq = [];
  for (const t of list) if (t && t.trim() && !seen.has(t)) { seen.add(t); uniq.push(t); }
  wantedByTier.push({ kind, texts: uniq, asked: list.length });
}
// The name depends on the voice settings as well as the text: the service worker caches clips by URL, so a clip made with another
// voice must never reuse an old name.
const fileFor = (text) => createHash('sha1').update(`${MODEL}:${SPEAKER ?? ''}:${LENGTH}\n${text}`, 'utf8').digest('hex').slice(0, 16) + '.m4a';
console.log(`source ${src.source}: ${src.words.length} words, ${src.colours.length} colours; voice ${MODEL}${SPEAKER != null ? ' speaker ' + SPEAKER : ''} length_scale ${LENGTH}`);
for (const t of wantedByTier) console.log(`  ${t.kind.padEnd(22)} ${String(t.texts.length).padStart(4)} clips`);
if (DRY) process.exit(0);

// ---- 2. tools -----------------------------------------------------------------------------------------------------------
const py = path.join(VENV, 'bin/python');
const model = path.join(MODELS, MODEL + '.onnx');
if (!fs.existsSync(py)) die(`no Piper venv at ${VENV}\n  Create one:  python3 -m venv <dir> && <dir>/bin/pip install piper-tts\n  then pass --venv <dir> or set SNAPSAY_TTS_VENV.`);
if (!fs.existsSync(model) || !fs.existsSync(model + '.json')) die(`voice files missing: ${model}(.json)\n  Download ${MODEL}.onnx and ${MODEL}.onnx.json from https://huggingface.co/rhasspy/piper-voices/tree/main/ne/ne_NP\n  into ${MODELS} (or pass --models <dir> / set SNAPSAY_TTS_MODELS).`);
if (spawnSync('afconvert', ['-h'], { stdio: 'ignore' }).error) die('afconvert (macOS) is needed to encode AAC');

// ---- 3. wav helpers -----------------------------------------------------------------------------------------------------
function readWav(file) {
  const b = fs.readFileSync(file);
  const rate = b.readUInt32LE(24);
  let o = 12;
  while (o < b.length - 8) {
    const id = b.toString('ascii', o, o + 4);
    const n = b.readUInt32LE(o + 4);
    if (id === 'data') {
      const d = b.subarray(o + 8, o + 8 + n);
      const x = new Float32Array(d.length >> 1);
      for (let i = 0; i < x.length; i++) x[i] = d.readInt16LE(i * 2) / 32768;
      return { x, rate };
    }
    o += 8 + n + (n & 1);
  }
  throw new Error('no data chunk in ' + file);
}
function writeWav(file, x, rate) {
  const b = Buffer.alloc(44 + x.length * 2);
  b.write('RIFF', 0); b.writeUInt32LE(36 + x.length * 2, 4); b.write('WAVEfmt ', 8);
  b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22); b.writeUInt32LE(rate, 24); b.writeUInt32LE(rate * 2, 28);
  b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34); b.write('data', 36); b.writeUInt32LE(x.length * 2, 40);
  for (let i = 0; i < x.length; i++) b.writeInt16LE(Math.round(Math.max(-1, Math.min(1, x[i])) * 32767), 44 + i * 2);
  fs.writeFileSync(file, b);
}
// Trim leading/trailing silence (keeps 40 ms before, 120 ms after), fade the edges, peak-normalise to -2 dBFS.
const TARGET_PEAK = 0.794;
function polish(x, rate) {
  let peak = 0;
  for (const v of x) peak = Math.max(peak, Math.abs(v));
  if (peak < 1e-4) return { x, rate, silent: true, peak };
  const th = peak * 0.02;
  let s = 0, e = x.length - 1;
  while (s < x.length && Math.abs(x[s]) < th) s++;
  while (e > s && Math.abs(x[e]) < th) e--;
  s = Math.max(0, s - Math.round(rate * 0.04));
  e = Math.min(x.length - 1, e + Math.round(rate * 0.12));
  const y = x.slice(s, e + 1);
  let p2 = 0;
  for (const v of y) p2 = Math.max(p2, Math.abs(v));
  const g = TARGET_PEAK / p2;
  const fin = Math.round(rate * 0.006), fout = Math.round(rate * 0.06);
  for (let i = 0; i < y.length; i++) {
    let m = g;
    if (i < fin) m *= i / fin;
    const k = y.length - 1 - i;
    if (k < fout) m *= k / fout;
    y[i] *= m;
  }
  let clipped = 0;
  for (const v of y) if (Math.abs(v) >= 0.999) clipped++;
  return { x: y, rate, silent: false, peak: p2, clipped };
}

// afconvert pads the header with a ~3 KB `free` atom (page alignment). Drop it and move the chunk offsets so every clip is
// ~3 KB smaller (there are over a thousand of them). Result: ftyp + moov + mdat, moov first so it can start playing at once.
function stripPadding(buf) {
  const atoms = [];
  for (let o = 0; o < buf.length;) {
    const n = buf.readUInt32BE(o);
    if (n < 8) return buf;
    atoms.push({ type: buf.toString('ascii', o + 4, o + 8), start: o, size: n });
    o += n;
  }
  const moov = atoms.find((a) => a.type === 'moov');
  const mdat = atoms.find((a) => a.type === 'mdat');
  if (!moov || !mdat || moov.start > mdat.start) return buf;
  const keep = atoms.filter((a) => a.type !== 'free' && a.type !== 'skip');
  const newMdatStart = keep.filter((a) => a.start < mdat.start).reduce((n, a) => n + a.size, 0);
  const delta = mdat.start - newMdatStart;
  if (delta === 0) return buf;
  const out = Buffer.concat(keep.map((a) => buf.subarray(a.start, a.start + a.size)));
  const moovAt = keep.filter((a) => a.start < moov.start).reduce((n, a) => n + a.size, 0);
  const patch = (from, to) => {
    for (let o = from; o < to;) {
      const n = out.readUInt32BE(o);
      const type = out.toString('ascii', o + 4, o + 8);
      if (['moov', 'trak', 'mdia', 'minf', 'stbl'].includes(type)) patch(o + 8, o + n);
      else if (type === 'stco') { const c = out.readUInt32BE(o + 12); for (let i = 0; i < c; i++) out.writeUInt32BE(out.readUInt32BE(o + 16 + i * 4) - delta, o + 16 + i * 4); }
      else if (type === 'co64') { const c = out.readUInt32BE(o + 12); for (let i = 0; i < c; i++) out.writeBigUInt64BE(out.readBigUInt64BE(o + 16 + i * 8) - BigInt(delta), o + 16 + i * 8); }
      o += n;
    }
  };
  patch(moovAt, moovAt + moov.size);
  return out;
}

// ---- 4. index + plan ----------------------------------------------------------------------------------------------------
fs.mkdirSync(OUT, { recursive: true });
const indexFile = path.join(OUT, 'index.json');
const settings = `${MODEL}|${SPEAKER}|${LENGTH}|${BITRATE}|trim2-peak${TARGET_PEAK}|strip1`;
let old = null;
try { old = JSON.parse(fs.readFileSync(indexFile, 'utf8')); } catch { /* first run */ }
const regen = FORCE || !old || old.settings !== settings;
if (old && old.settings !== settings && !FORCE) console.log('voice settings changed since the last run: regenerating every clip');
const sizeOf = (f) => fs.statSync(path.join(OUT, f)).size;
const have = (f) => fs.existsSync(path.join(OUT, f));

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'snapsay-tts-'));
const clips = {};
const report = [];
const problems = [];
let total = 0, stop = false;
for (const tier of wantedByTier) {
  if (stop) { report.push({ kind: tier.kind, clips: 0, bytes: 0, skipped: tier.texts.length }); continue; }
  const todo = tier.texts.filter((t) => regen || !have(fileFor(t)));
  if (todo.length) {
    const dir = fs.mkdtempSync(path.join(tmp, 'w-'));
    const jobs = todo.map((t) => ({ id: fileFor(t).slice(0, 16), text: t }));
    const args = ['-I', path.join(ROOT, 'tools/piper-batch.py'), '--model', model, '--length-scale', String(LENGTH), '--out', dir];
    if (SPEAKER != null) args.push('--speaker', String(SPEAKER));
    process.stdout.write(`  ${tier.kind}: synthesising ${todo.length} ...`);
    try { execFileSync(py, args, { input: JSON.stringify(jobs), stdio: ['pipe', 'ignore', 'inherit'], maxBuffer: 1 << 26 }); } catch (e) { die('Piper failed: ' + e.message); }
    for (const j of jobs) {
      const { x, rate } = readWav(path.join(dir, j.id + '.wav'));
      const r = polish(x, rate);
      const secs = r.x.length / rate;
      const limit = tier.kind === 'words' || tier.kind === 'colours' ? 4 : 10;
      if (r.silent) problems.push(`${j.text}: silent`);
      else if (secs < 0.25) problems.push(`${j.text}: only ${secs.toFixed(2)} s`);
      else if (secs > limit) problems.push(`${j.text}: ${secs.toFixed(1)} s (long)`);
      if (r.clipped > 2) problems.push(`${j.text}: ${r.clipped} clipped samples`);
      writeWav(path.join(dir, j.id + '.pol.wav'), r.x, rate);
      execFileSync('afconvert', ['-f', 'm4af', '-d', 'aac', '-b', String(BITRATE), '-c', '1', path.join(dir, j.id + '.pol.wav'), path.join(dir, j.id + '.m4a')]);
      fs.writeFileSync(path.join(OUT, j.id + '.m4a'), stripPadding(fs.readFileSync(path.join(dir, j.id + '.m4a'))));
    }
    console.log(' done');
  }
  const bytes = tier.texts.reduce((n, t) => n + sizeOf(fileFor(t)), 0);
  if (MAX_BYTES && total + bytes > MAX_BYTES) {
    // Over budget: this tier and the lower-priority ones are not shipped.
    for (const t of tier.texts) fs.rmSync(path.join(OUT, fileFor(t)), { force: true });
    report.push({ kind: tier.kind, clips: 0, bytes: 0, skipped: tier.texts.length, wouldBe: bytes });
    stop = true;
    continue;
  }
  total += bytes;
  for (const t of tier.texts) clips[t] = fileFor(t);
  report.push({ kind: tier.kind, clips: tier.texts.length, bytes });
}
fs.rmSync(tmp, { recursive: true, force: true });

// Remove clips nobody needs any more.
const keepFiles = new Set(Object.values(clips));
let removed = 0;
for (const f of fs.readdirSync(OUT)) if (f.endsWith('.m4a') && !keepFiles.has(f)) { fs.rmSync(path.join(OUT, f)); removed++; }

const sortedClips = Object.fromEntries(Object.entries(clips).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
const next = {
  lang: LANG, bcp47: BCP47,
  voice: `Piper ${MODEL}${SPEAKER != null ? ' speaker ' + SPEAKER : ''}, length_scale ${LENGTH}`,
  dataset: voiceInfo.dataset,
  licence: voiceInfo.licence,
  attribution: voiceInfo.attribution,
  settings,
  generated: new Date().toISOString().slice(0, 10), // kept from the previous index when nothing else changed (below)
  clips: sortedClips,
};
const unchanged = old && JSON.stringify({ ...old, generated: 0 }) === JSON.stringify({ ...next, generated: 0 });
if (unchanged) next.generated = old.generated;
fs.writeFileSync(path.join(OUT, 'NOTICE.txt'), `Nepali voice clips (*.m4a) in this folder\n\n` +
  `These audio files are generated speech and are distributed under the licence ${voiceInfo.licence}` +
  (voiceInfo.licence.startsWith('CC-BY-SA') ? ' (Creative Commons Attribution-ShareAlike 4.0 International, https://creativecommons.org/licenses/by-sa/4.0/).\nIf you copy, adapt or redistribute them you must give the credit below and share your adaptations under the same licence.\n' : '.\n') +
  `\n${voiceInfo.attribution}\n\nDataset: ${voiceInfo.dataset}\nSynthesis: Piper (https://github.com/OHF-Voice/piper1-gpl), settings: ${next.voice}.\nThe app's own code is not covered by this notice.\n`);
fs.writeFileSync(indexFile, JSON.stringify(next, null, 1) + '\n');

// ---- 5. report ----------------------------------------------------------------------------------------------------------
console.log('\nkind'.padEnd(24) + 'clips'.padStart(7) + 'bytes'.padStart(11));
for (const r of report) console.log(r.kind.padEnd(23) + String(r.clips).padStart(7) + String(r.bytes).padStart(11) + (r.skipped ? `   SKIPPED ${r.skipped} (over the ${(MAX_BYTES / 1048576).toFixed(0)} MB budget${r.wouldBe ? '; would be ' + r.wouldBe + ' bytes' : ''})` : ''));
console.log(`\n${keepFiles.size} clips, ${total} bytes (${(total / 1048576).toFixed(2)} MB) + index.json ${fs.statSync(indexFile).size} bytes; ${removed} stale clips removed -> ${path.relative(process.cwd(), OUT) || '.'}`);
if (problems.length) console.log(`\n${problems.length} clip warnings:\n  - ` + problems.join('\n  - '));
