// Zero-shot image recogniser: CLIP-style text/image embeddings via transformers.js (onnxruntime-node).
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile, rename } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  env, AutoTokenizer, AutoProcessor, RawImage,
  CLIPTextModelWithProjection, CLIPVisionModelWithProjection,
  SiglipTextModel, SiglipVisionModel,
} from '@huggingface/transformers';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const MODEL_CACHE_DIR = path.join(ROOT, '.models');
env.cacheDir = MODEL_CACHE_DIR;
env.allowLocalModels = false;

// ---------------------------------------------------------------------------
// TUNING CONSTANTS - everything chosen by test/bench.mjs lives here.
// ---------------------------------------------------------------------------
// Per-model: kind, softmax temperature (cosine similarity is multiplied by `scale` before softmax; CLIP's learned
// logit scale is ~100, the split ONNX exports do not carry it, and SigLIP's sigmoid scale/bias are not exported
// either, so the scale is a benchmarked constant), and the "confident" rule:
//   confident = top score >= minScore AND (top score - second score) >= minMargin.
export const MODELS = {
  'Xenova/clip-vit-base-patch32': { kind: 'clip', scale: 100, minScore: 0.5, minMargin: 0.2 },
  'Xenova/clip-vit-base-patch16': { kind: 'clip', scale: 100, minScore: 0.5, minMargin: 0.2 },
  'Xenova/siglip-base-patch16-224': { kind: 'siglip', scale: 75, minScore: 0.6, minMargin: 0.3 },
  'Xenova/mobileclip_s2': { kind: 'clip', padLen: 77, scale: 100, minScore: 0.5, minMargin: 0.2 },
};
export const DEFAULT_MODEL = 'Xenova/siglip-base-patch16-224';
export const DEFAULT_DTYPE = 'q8';
export const WORD_TEMPLATES = ['a photo of a {x}', 'a close-up photo of a {x}'];
export const COLOUR_TEMPLATES = ['a {c} object', 'something {c}'];
// ---------------------------------------------------------------------------

function normalise(v) {
  let n = 0;
  for (const x of v) n += x * x;
  n = Math.sqrt(n) || 1;
  const out = new Float32Array(v.length);
  for (let i = 0; i < v.length; i++) out[i] = v[i] / n;
  return out;
}

function softmax(logits) {
  let max = -Infinity;
  for (const x of logits) if (x > max) max = x;
  const e = logits.map((x) => Math.exp(x - max));
  const sum = e.reduce((a, b) => a + b, 0);
  return e.map((x) => x / sum);
}

function topK(ids, probs, k) {
  return ids
    .map((id, i) => ({ id, score: Math.round(probs[i] * 10000) / 10000 }))
    .sort((a, b) => b.score - a.score)
    .slice(0, k);
}

export function isConfident(sortedGuesses, c) {
  const [a, b] = sortedGuesses;
  if (!a) return false;
  return a.score >= c.minScore && a.score - (b ? b.score : 0) >= c.minMargin;
}

export async function createRecogniser({
  vocab, model = DEFAULT_MODEL, dtype = DEFAULT_DTYPE,
  wordTemplates = WORD_TEMPLATES, colourTemplates = COLOUR_TEMPLATES,
  cacheDir = MODEL_CACHE_DIR, config = {},
}) {
  const cfg = { ...(MODELS[model] || { kind: 'clip', scale: 100, minScore: 0.5, minMargin: 0.2 }), ...config };
  const logitScale = cfg.scale;
  const siglip = cfg.kind === 'siglip';
  const t0 = performance.now();
  const TextModel = siglip ? SiglipTextModel : CLIPTextModelWithProjection;
  const VisionModel = siglip ? SiglipVisionModel : CLIPVisionModelWithProjection;
  const [tokenizer, processor, textModel, visionModel] = await Promise.all([
    AutoTokenizer.from_pretrained(model),
    AutoProcessor.from_pretrained(model),
    TextModel.from_pretrained(model, { dtype }),
    VisionModel.from_pretrained(model, { dtype }),
  ]);
  const pick = (o) => o.text_embeds ?? o.image_embeds ?? o.pooler_output;

  async function embedTexts(texts) {
    const inputs = tokenizer(texts.map((t) => (siglip ? t.toLowerCase() : t)),
      siglip || cfg.padLen ? { padding: 'max_length', max_length: cfg.padLen || 64, truncation: true } : { padding: true, truncation: true });
    const out = pick(await textModel(inputs));
    const [n, d] = out.dims;
    return Array.from({ length: n }, (_, i) => normalise(out.data.subarray(i * d, (i + 1) * d)));
  }

  async function embedGroups(items, templates, fill) {
    // items: [{id, phrases:[]}] -> one averaged, normalised vector per item
    const texts = [], owner = [];
    for (const it of items) for (const p of it.phrases) for (const t of templates) { texts.push(fill(t, p)); owner.push(it.id); }
    const vecs = await embedTexts(texts);
    return items.map((it) => {
      const acc = new Float32Array(vecs[0].length);
      owner.forEach((o, i) => { if (o === it.id) for (let j = 0; j < acc.length; j++) acc[j] += vecs[i][j]; });
      return normalise(acc);
    });
  }

  const wordItems = vocab.words.map((w) => ({ id: w.id, phrases: w.prompts?.length ? w.prompts : [w.en] }));
  const colourItems = vocab.colours.map((c) => ({ id: c.id, phrases: [c.en] }));
  const key = createHash('sha256')
    .update(JSON.stringify({ model, dtype, wordTemplates, colourTemplates, wordItems, colourItems })).digest('hex').slice(0, 24);
  const cacheFile = path.join(cacheDir, 'text-embeddings', `${key}.json`);
  let wordVecs, colourVecs;
  try {
    const c = JSON.parse(await readFile(cacheFile, 'utf8'));
    const dec = (b64) => { const b = Buffer.from(b64, 'base64'); return new Float32Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.length)); };
    const split = (flat, n) => { const d = flat.length / n; return Array.from({ length: n }, (_, i) => flat.subarray(i * d, (i + 1) * d)); };
    wordVecs = split(dec(c.words), wordItems.length);
    colourVecs = split(dec(c.colours), colourItems.length);
  } catch {
    wordVecs = await embedGroups(wordItems, wordTemplates, (t, x) => t.replace('{x}', x));
    colourVecs = await embedGroups(colourItems, colourTemplates, (t, x) => t.replace('{c}', x));
    const enc = (vs) => Buffer.from(Float32Array.from(vs.flatMap((v) => Array.from(v))).buffer).toString('base64');
    await mkdir(path.dirname(cacheFile), { recursive: true });
    const tmp = `${cacheFile}.${process.pid}.tmp`;
    await writeFile(tmp, JSON.stringify({ model, dtype, words: enc(wordVecs), colours: enc(colourVecs) }));
    await rename(tmp, cacheFile);
  }

  const wordIds = wordItems.map((w) => w.id);
  const colourIds = colourItems.map((c) => c.id);
  const sims = (img, vecs) => vecs.map((v) => { let s = 0; for (let i = 0; i < v.length; i++) s += v[i] * img[i]; return s; });

  async function embedImage(buf) {
    const image = await RawImage.fromBlob(new Blob([buf], { type: 'image/jpeg' }));
    const inputs = await processor(image);
    const out = pick(await visionModel(inputs));
    return normalise(out.data.subarray(0, out.dims[1]));
  }

  // One inference at a time.
  let chain = Promise.resolve();
  function serial(fn) {
    const run = chain.then(fn, fn);
    chain = run.catch(() => {});
    return run;
  }

  // Full probability vectors, for the benchmark and for recognise().
  function score(buf) {
    return serial(async () => {
      const t = performance.now();
      const img = await embedImage(buf);
      const wordSims = sims(img, wordVecs), colourSims = sims(img, colourVecs);
      const words = softmax(wordSims.map((s) => s * logitScale));
      const colours = softmax(colourSims.map((s) => s * logitScale));
      return { words, colours, ms: performance.now() - t, wordSims, colourSims };
    });
  }

  async function recognise(buf) {
    const { words, colours, ms } = await score(buf);
    const guesses = topK(wordIds, words, 5);
    return {
      guesses, confident: isConfident(guesses, cfg),
      colours: topK(colourIds, colours, 3), ms: Math.round(ms),
    };
  }

  return { model, dtype, config: cfg, wordIds, colourIds, loadMs: performance.now() - t0, score, recognise };
}

export function softmaxScaled(sims, scale) {
  return softmax(sims.map((x) => x * scale));
}
