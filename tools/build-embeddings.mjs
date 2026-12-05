// Precompute the text side of the on-device recogniser, on the Mac, so the phone only needs the VISION encoder.
//
//   node tools/build-embeddings.mjs                      # chosen model -> public/model/ (embeddings.bin + embeddings.json + vision files)
//   node tools/build-embeddings.mjs --model Xenova/mobileclip_s2 --vision-dtype fp16 --out /tmp/emb-x --no-copy
//
// Options (all optional):
//   --model <hf id>          text+vision model family (default: DEFAULT_MODEL below)
//   --vision-dtype <dtype>   vision ONNX variant the phone will run: fp32|fp16|q8|int8|uint8|q4|q4f16|bnb4
//   --text-dtype <dtype>     text model dtype used here on the Mac (default fp32, the reference)
//   --out <dir>              output directory (default public/model)
//   --vocab <file>           default data/vocab.json
//   --scale/--min-score/--min-margin   softmax scale and "confident" rule; if omitted they are kept from the
//                            existing embeddings.json in --out, else taken from the table below
//   --no-copy                do not copy the vision .onnx and preprocessor config next to the embeddings
//   (the copy is renamed vision_<model>_<dtype>.onnx, e.g. vision_mobileclip_s0_fp16.onnx)
//
// Output rows: one L2-normalised Float32 row per word (vocab order), then one per colour. Prompt templates are the
// same ones server/recogniser.mjs uses; prompts for a word are averaged then re-normalised.
import { createHash } from 'node:crypto';
import { copyFile, mkdir, readFile, writeFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  env, AutoTokenizer, CLIPTextModelWithProjection, SiglipTextModel,
} from '@huggingface/transformers';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MODEL_CACHE_DIR = path.join(ROOT, '.models');
env.cacheDir = MODEL_CACHE_DIR;
env.allowLocalModels = false;

// ---- Defaults (the chosen model; see README "On-device recogniser") ---------------------------------------------
const DEFAULT_MODEL = 'Xenova/mobileclip_s0';
const DEFAULT_VISION_DTYPE = 'fp16';
const DEFAULT_RULE = { scale: 50, minScore: 0.6, minMargin: 0.5 }; // starting point; the shipped values were recalibrated for S0 with ../.context/ondevice-bench.mjs --junk (README)
// kind: tokenizer/model family. padLen: pad to fixed length (SigLIP needs 64; the MobileCLIP graph wants 77).
const FAMILY = {
  'Xenova/clip-vit-base-patch32': { kind: 'clip' },
  'Xenova/clip-vit-base-patch16': { kind: 'clip' },
  'Xenova/mobileclip_s0': { kind: 'clip', padLen: 77 },
  'Xenova/mobileclip_s1': { kind: 'clip', padLen: 77 },
  'Xenova/mobileclip_s2': { kind: 'clip', padLen: 77 },
  'Xenova/siglip-base-patch16-224': { kind: 'siglip' },
  'onnx-community/siglip2-base-patch16-224-ONNX': { kind: 'siglip' },
  'onnx-community/siglip2-base-patch32-256-ONNX': { kind: 'siglip' },
};
const WORD_TEMPLATES = ['a photo of a {x}', 'a close-up photo of a {x}'];
const COLOUR_TEMPLATES = ['a {c} object', 'something {c}'];
const SUFFIX = { fp32: '', fp16: '_fp16', q8: '_quantized', int8: '_int8', uint8: '_uint8', q4: '_q4', q4f16: '_q4f16', bnb4: '_bnb4' };
// -----------------------------------------------------------------------------------------------------------------

const arg = (n, d) => { const i = process.argv.indexOf(`--${n}`); return i > 0 ? process.argv[i + 1] : d; };
const model = arg('model', DEFAULT_MODEL);
const visionDtype = arg('vision-dtype', DEFAULT_VISION_DTYPE);
const textDtype = arg('text-dtype', 'fp32');
const outDir = path.resolve(ROOT, arg('out', 'public/model'));
const vocabPath = path.resolve(ROOT, arg('vocab', 'data/vocab.json'));
const fam = FAMILY[model] || { kind: arg('kind', 'clip') };
const siglip = fam.kind === 'siglip';

let prev = {};
try { prev = JSON.parse(await readFile(path.join(outDir, 'embeddings.json'), 'utf8')); } catch { /* first run */ }
const num = (flag, kept, dflt) => (arg(flag) !== undefined ? Number(arg(flag)) : kept ?? dflt);
const rule = {
  scale: num('scale', prev.scale, DEFAULT_RULE.scale),
  minScore: num('min-score', prev.confident?.minScore, DEFAULT_RULE.minScore),
  minMargin: num('min-margin', prev.confident?.minMargin, DEFAULT_RULE.minMargin),
};

function normalise(v) {
  let n = 0;
  for (const x of v) n += x * x;
  n = Math.sqrt(n) || 1;
  const out = new Float32Array(v.length);
  for (let i = 0; i < v.length; i++) out[i] = v[i] / n;
  return out;
}

const vocab = JSON.parse(await readFile(vocabPath, 'utf8'));
const wordItems = vocab.words.map((w) => ({ id: w.id, phrases: w.prompts?.length ? w.prompts : [w.en] }));
const colourItems = vocab.colours.map((c) => ({ id: c.id, phrases: [c.en] }));

const t0 = performance.now();
const tokenizer = await AutoTokenizer.from_pretrained(model);
const textModel = await (siglip ? SiglipTextModel : CLIPTextModelWithProjection).from_pretrained(model, { dtype: textDtype });
const pick = (o) => o.text_embeds ?? o.pooler_output;

async function embedTexts(texts) {
  const inputs = tokenizer(texts.map((t) => (siglip ? t.toLowerCase() : t)),
    siglip || fam.padLen ? { padding: 'max_length', max_length: fam.padLen || 64, truncation: true } : { padding: true, truncation: true });
  const out = pick(await textModel(inputs));
  const [n, d] = out.dims;
  return Array.from({ length: n }, (_, i) => normalise(out.data.subarray(i * d, (i + 1) * d)));
}

async function embedGroups(items, templates, fill) {
  const texts = [], owner = [];
  for (const it of items) for (const p of it.phrases) for (const t of templates) { texts.push(fill(t, p)); owner.push(it.id); }
  const vecs = [];
  for (let i = 0; i < texts.length; i += 64) vecs.push(...await embedTexts(texts.slice(i, i + 64)));
  return items.map((it) => {
    const acc = new Float32Array(vecs[0].length);
    owner.forEach((o, i) => { if (o === it.id) for (let j = 0; j < acc.length; j++) acc[j] += vecs[i][j]; });
    return normalise(acc);
  });
}

const wordVecs = await embedGroups(wordItems, WORD_TEMPLATES, (t, x) => t.replace('{x}', x));
const colourVecs = await embedGroups(colourItems, COLOUR_TEMPLATES, (t, x) => t.replace('{c}', x));
const dim = wordVecs[0].length;
const all = new Float32Array((wordVecs.length + colourVecs.length) * dim);
[...wordVecs, ...colourVecs].forEach((v, i) => all.set(v, i * dim));

// Vision preprocessing as recorded by the model's own preprocessor_config.json.
const modelDir = path.join(MODEL_CACHE_DIR, model);
const pre = JSON.parse(await readFile(path.join(modelDir, 'preprocessor_config.json'), 'utf8'));
const edge = pre.size?.shortest_edge ?? pre.size?.height ?? pre.crop_size?.height;
const preprocess = {
  size: pre.crop_size?.height ?? edge,           // network input is size x size
  resizeShortEdge: pre.do_center_crop ? edge : null, // CLIP style: resize short edge then centre-crop; null = squash to size x size
  mean: pre.do_normalize ? pre.image_mean : [0, 0, 0],
  std: pre.do_normalize ? pre.image_std : [1, 1, 1],
  resample: pre.resample === 3 ? 'bicubic' : 'bilinear',
};
const srcName = `vision_model${SUFFIX[visionDtype]}.onnx`;
const visionSrc = path.join(modelDir, 'onnx', srcName);
// Shipped under a name that says which model it is (vision_mobileclip_s0_fp16.onnx), so two models never share a URL and a
// stale HTTP/Cache copy of the old one can never be mistaken for the new one.
const visionFile = `vision_${model.split('/').pop().replace(/[^\w.-]+/g, '_')}_${visionDtype}.onnx`;
const visionBytes = (await stat(visionSrc)).size;

const hash = createHash('sha256')
  .update(JSON.stringify({ wordItems, colourItems, WORD_TEMPLATES, COLOUR_TEMPLATES })).digest('hex').slice(0, 16);

const meta = {
  version: 1,
  model,
  kind: fam.kind,
  textDtype,
  dim,
  words: wordItems.map((w) => w.id),
  colours: colourItems.map((c) => c.id),
  templates: { word: WORD_TEMPLATES, colour: COLOUR_TEMPLATES },
  scale: rule.scale,
  confident: { minScore: rule.minScore, minMargin: rule.minMargin },
  vocabHash: hash,
  // sha256 lets build-static.mjs and the browser refuse an embeddings.bin that does not belong to this json (same size, other model)
  bin: { file: 'embeddings.bin', dtype: 'float32', rows: wordItems.length + colourItems.length, wordRows: wordItems.length, sha256: createHash('sha256').update(Buffer.from(all.buffer)).digest('hex').slice(0, 32) },
  vision: { file: visionFile, dtype: visionDtype, bytes: visionBytes, preprocess },
};

await mkdir(outDir, { recursive: true });
await writeFile(path.join(outDir, 'embeddings.bin'), Buffer.from(all.buffer));
await writeFile(path.join(outDir, 'embeddings.json'), `${JSON.stringify(meta)}\n`);
if (!process.argv.includes('--no-copy')) {
  await copyFile(visionSrc, path.join(outDir, visionFile));
  await copyFile(path.join(modelDir, 'preprocessor_config.json'), path.join(outDir, 'preprocessor_config.json'));
}
const kb = (n) => `${(n / 1024).toFixed(1)} KB`;
console.log(`model ${model} (text ${textDtype}, vision ${visionDtype}), dim ${dim}, ${wordItems.length} words + ${colourItems.length} colours, vocab hash ${hash}`);
console.log(`scale ${rule.scale}, confident minScore ${rule.minScore} minMargin ${rule.minMargin}`);
console.log(`${path.join(outDir, 'embeddings.bin')}  ${kb(all.byteLength)}`);
console.log(`${path.join(outDir, 'embeddings.json')}  ${kb(JSON.stringify(meta).length)}`);
console.log(`vision ${visionFile}  ${(visionBytes / 1e6).toFixed(1)} MB${process.argv.includes('--no-copy') ? ' (not copied)' : ' (copied)'}`);
console.log(`done in ${((performance.now() - t0) / 1000).toFixed(1)}s`);
