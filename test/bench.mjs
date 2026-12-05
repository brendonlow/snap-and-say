// Benchmark candidate models on the labelled photos in test/photos/manifest.json.
// Usage: node test/bench.mjs [--vocab data/vocab.json] [--models "id:dtype,id:dtype"] [--templates default|photo|toy|bare]
//
// Besides the clean labelled photos, every candidate photo that was reviewed and rejected (off-vocab, art, people,
// landscapes: listed in test/photos/candidates*.json but not in manifest.json) is used as a "junk" set. A confident
// answer on junk is a false alarm, so thresholds are chosen to keep both clean precision and the junk false-alarm
// rate in check (see SELECTION below).
import { readFile, readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRecogniser, softmaxScaled, isConfident, DEFAULT_MODEL, DEFAULT_DTYPE, MODELS, MODEL_CACHE_DIR, WORD_TEMPLATES } from '../server/recogniser.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const PHOTOS = path.join(HERE, 'photos');
const arg = (n, d) => { const i = process.argv.indexOf(`--${n}`); return i > 0 ? process.argv[i + 1] : d; };
const vocab = JSON.parse(await readFile(path.resolve(ROOT, arg('vocab', 'data/vocab.json')), 'utf8'));
const manifest = JSON.parse(await readFile(path.join(PHOTOS, 'manifest.json'), 'utf8'));
const kept = new Set(manifest.map((m) => m.file));
const junk = [];
for (const f of (await readdir(PHOTOS)).filter((f) => /^candidates.*\.json$/.test(f))) {
  for (const m of JSON.parse(await readFile(path.join(PHOTOS, f), 'utf8'))) if (!kept.has(m.file) && m.kind === 'word') junk.push(m);
}
const PRESETS = { default: WORD_TEMPLATES, photo: ['a photo of a {x}'], toy: ['a photo of a {x}', 'a close-up photo of a {x}', 'a toy {x}'], bare: ['{x}'] };
const wordTemplates = PRESETS[arg('templates', 'default')];
const models = arg('models', [
  'Xenova/clip-vit-base-patch32:fp32', 'Xenova/clip-vit-base-patch32:q8',
  'Xenova/clip-vit-base-patch16:fp32', 'Xenova/clip-vit-base-patch16:q8',
  'Xenova/siglip-base-patch16-224:fp32', 'Xenova/siglip-base-patch16-224:q8',
  'Xenova/mobileclip_s2:fp32', 'Xenova/mobileclip_s2:q8',
].join(',')).split(',').map((s) => { const i = s.lastIndexOf(':'); return { id: s.slice(0, i), dtype: s.slice(i + 1) }; });

// SELECTION: over scale x minScore x minMargin, maximise coverage of clean photos subject to
//   clean precision >= MIN_PRECISION and junk false-alarm rate <= MAX_JUNK_CONFIDENT.
const MIN_PRECISION = 0.9, MAX_JUNK_CONFIDENT = 0.25;
const SCALES = [50, 75, 100, 150, 200, 300];

const SUFFIX = { fp32: '', fp16: '_fp16', q8: '_quantized', int8: '_int8', uint8: '_uint8', q4: '_q4' };
async function sizeMB(id, dtype) {
  let t = 0;
  for (const part of ['text_model', 'vision_model']) {
    try { t += (await stat(path.join(MODEL_CACHE_DIR, id, 'onnx', `${part}${SUFFIX[dtype]}.onnx`))).size; } catch { /* missing */ }
  }
  return t / 1e6;
}
const pct = (x) => (Number.isNaN(x) ? 'n/a' : `${(100 * x).toFixed(1)}%`);
const quantile = (a, q) => { const s = [...a].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.floor(q * s.length))]; };
const rankOf = (ids, probs) => ids.map((x, i) => ({ id: x, score: probs[i] })).sort((a, b) => b.score - a.score);

console.log(`vocab: ${vocab.words.length} words; photos: ${manifest.filter((m) => m.kind === 'word').length} word (${new Set(manifest.filter((m) => m.kind === 'word').map((m) => m.id)).size} distinct), ${manifest.filter((m) => m.kind === 'colour').length} colour, ${junk.length} rejected "junk"; templates: ${arg('templates', 'default')}\n`);

const rows = [];
for (const { id, dtype } of models) {
  let rec;
  try { rec = await createRecogniser({ vocab, model: id, dtype, wordTemplates }); } catch (e) { console.log(`${id} ${dtype}: FAILED ${e.message.split('\n')[0]}\n`); continue; }
  const load = async (list) => Promise.all(list.map(async (m) => readFile(path.join(PHOTOS, m.file))));
  const mb = await load(manifest), jb = await load(junk);
  await rec.score(mb[0]); await rec.score(mb[0]); // warm-up
  const times = [];
  const run = async (list, bufs) => {
    const out = [];
    for (let i = 0; i < list.length; i++) { const r = await rec.score(bufs[i]); times.push(r.ms); out.push({ m: list[i], r }); }
    return out;
  };
  const all = await run(manifest, mb);
  const J = await run(junk, jb);
  const W = all.filter((x) => x.m.kind === 'word');
  const C = all.filter((x) => x.m.kind === 'colour');
  const wordRank = (x, scale) => rankOf(rec.wordIds, softmaxScaled(x.r.wordSims, scale));
  const colourRank = (x, scale) => rankOf(rec.colourIds, softmaxScaled(x.r.colourSims, scale));
  const top1 = W.filter((x) => wordRank(x, 100)[0].id === x.m.id).length / W.length;
  const top3 = W.filter((x) => wordRank(x, 100).slice(0, 3).some((g) => g.id === x.m.id)).length / W.length;
  const c1 = C.filter((x) => colourRank(x, 100)[0].id === x.m.id).length / C.length;
  const c2 = C.filter((x) => colourRank(x, 100).slice(0, 2).some((g) => g.id === x.m.id)).length / C.length;

  // Confidence sweep
  const ev = (scale, minScore, minMargin) => {
    const c = { minScore, minMargin };
    const k = W.filter((x) => isConfident(wordRank(x, scale), c));
    const j = J.filter((x) => isConfident(wordRank(x, scale), c));
    return { scale, minScore, minMargin, cov: k.length / W.length, prec: k.length ? k.filter((x) => wordRank(x, scale)[0].id === x.m.id).length / k.length : NaN, junk: J.length ? j.length / J.length : 0 };
  };
  let best = null;
  for (const scale of SCALES) for (let s = 0.2; s <= 0.951; s += 0.05) for (let g = 0; g <= 0.601; g += 0.05) {
    const r = ev(scale, +s.toFixed(2), +g.toFixed(2));
    if (r.prec >= MIN_PRECISION && r.junk <= MAX_JUNK_CONFIDENT && (!best || r.cov > best.cov || (r.cov === best.cov && (r.junk < best.junk || (r.junk === best.junk && r.minMargin > best.minMargin))))) best = r;
  }
  const cur = ev(rec.config.scale, rec.config.minScore, rec.config.minMargin);

  const confusions = new Map();
  for (const x of W) { const t = wordRank(x, 100)[0].id; if (t !== x.m.id) { const k = `${x.m.id} -> ${t}`; confusions.set(k, (confusions.get(k) || 0) + 1); } }
  const top = [...confusions].sort((a, b) => b[1] - a[1]).slice(0, 5);

  const row = { id, dtype, top1, top3, c1, c2, med: quantile(times, 0.5), p95: quantile(times, 0.95), load: rec.loadMs, size: await sizeMB(id, dtype), cur, best };
  rows.push(row);
  console.log(`${id} [${dtype}] top1 ${pct(top1)} top3 ${pct(top3)} colour ${pct(c1)}/${pct(c2)} median ${row.med.toFixed(0)}ms p95 ${row.p95.toFixed(0)}ms load ${(row.load / 1000).toFixed(1)}s`);
  const show = (l, r) => r && console.log(`  ${l}: scale ${r.scale} minScore ${r.minScore} minMargin ${r.minMargin} -> coverage ${pct(r.cov)} precision ${pct(r.prec)} junk-confident ${pct(r.junk)}`);
  show('configured', cur);
  show('best sweep', best);
  console.log(`  top confusions: ${top.map(([k, n]) => `${k} x${n}`).join('; ') || 'none'}\n`);
  await rec.dispose?.();
}

console.log('| model | dtype | top-1 | top-3 | colour top-1/top-2 | median ms | p95 ms | size MB | best confident: scale/score/margin | coverage | precision | junk confident |');
console.log('|---|---|---|---|---|---|---|---|---|---|---|---|');
for (const r of rows) {
  const b = r.best;
  console.log(`| ${r.id} | ${r.dtype} | ${pct(r.top1)} | ${pct(r.top3)} | ${pct(r.c1)} / ${pct(r.c2)} | ${r.med.toFixed(0)} | ${r.p95.toFixed(0)} | ${r.size.toFixed(0)} | ${b ? `${b.scale}/${b.minScore}/${b.minMargin}` : 'none'} | ${b ? pct(b.cov) : '-'} | ${b ? pct(b.prec) : '-'} | ${b ? pct(b.junk) : '-'} |`);
}
console.log(`\ndefault in recogniser.mjs: ${DEFAULT_MODEL} ${DEFAULT_DTYPE} ${JSON.stringify(MODELS[DEFAULT_MODEL])}`);
