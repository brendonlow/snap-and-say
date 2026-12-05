// On-device recogniser: same result shape as the server's POST /api/recognise, computed in the browser.
//   import { init, recognise, status } from './ondevice/recogniser.js';
//   await init({ onProgress: ({ loaded, total, stage }) => ... });
//   const { guesses, confident, colours, ms } = await recognise(jpegBlob);
//
// Only the VISION encoder runs here. Word/colour text embeddings were precomputed on the Mac
// (tools/build-embeddings.mjs -> model/embeddings.{bin,json}). Everything loads by URLs relative to this file, so it
// works from any subpath; nothing is fetched from a CDN or Hugging Face.
import { fetchBytes } from './fetchcache.js';
import { prepare } from './preprocess.js';

const MODEL_BASE = new URL('../../model/', import.meta.url);
const VENDOR_BASE = new URL('../../vendor/ort/', import.meta.url);
const WORKER_URL = new URL('./worker.js', import.meta.url);

// Declared sizes are only used to scale the progress bar when a server sends no usable Content-Length.
const RUNTIMES = {
  wasm: { ort: 'ort.wasm.min.mjs', mjs: 'ort-wasm-simd-threaded.mjs', wasm: 'ort-wasm-simd-threaded.wasm', bytes: 14264838 },
  // WebGPU is supported by engine.js but its 28 MB runtime is not vendored (no speedup measured, see README). To enable:
  // copy ort.webgpu.min.mjs + ort-wasm-simd-threaded.jsep.{mjs,wasm} from onnxruntime-web/dist into vendor/ort/ and add:
  // webgpu: { ort: 'ort.webgpu.min.mjs', mjs: 'ort-wasm-simd-threaded.jsep.mjs', wasm: 'ort-wasm-simd-threaded.jsep.wasm', bytes: 28352885 },
};

let state = null;        // { meta, rows, worker|engine, offscreen, backend, inWorker }
let initPromise = null;

export const status = () => ({
  ready: !!state,
  backend: state?.backend ?? null,
  model: state ? `${state.meta.model} ${state.meta.vision.dtype}` : null,
  inWorker: state?.inWorker ?? null,
  offscreenDecode: state?.offscreen ?? null,
  load: state ? { fetchMs: state.load.fetchMs, sessionMs: state.load.sessionMs, firstRunMs: state.load.firstRunMs } : null,
});

// URLs a service worker should precache so the recogniser starts offline. (The model/wasm bytes are additionally
// kept in the Cache API by fetchcache.js, but the JS modules themselves come from the normal HTTP/service-worker cache.)
export function assetUrls({ modelBase = MODEL_BASE, backend = 'wasm' } = {}) {
  const r = RUNTIMES[backend];
  return [
    import.meta.url, new URL('./worker.js', import.meta.url).href, new URL('./engine.js', import.meta.url).href,
    new URL('./fetchcache.js', import.meta.url).href, new URL('./preprocess.js', import.meta.url).href,
    new URL(r.ort, VENDOR_BASE).href, new URL(r.mjs, VENDOR_BASE).href, new URL(r.wasm, VENDOR_BASE).href,
    new URL('embeddings.json', modelBase).href, new URL('embeddings.bin', modelBase).href,
  ];
}

export function init(opts = {}) {
  if (!initPromise) {
    initPromise = doInit(opts).catch((e) => { initPromise = null; throw e; });
  }
  return initPromise.then(() => { opts.onProgress?.({ loaded: 1, total: 1, stage: 'ready' }); return status(); });
}

async function doInit({ onProgress = () => {}, modelBase = MODEL_BASE, backend = 'wasm' } = {}) {
  modelBase = new URL(modelBase, location.href);
  const metaBytes = await fetchBytes(new URL('embeddings.json', modelBase).href);
  const meta = JSON.parse(new TextDecoder().decode(metaBytes));
  const binBytes = await fetchBytes(new URL(meta.bin.file, modelBase).href);
  const rows = new Float32Array(binBytes.buffer.slice(binBytes.byteOffset, binBytes.byteOffset + binBytes.byteLength));
  if (rows.length !== meta.bin.rows * meta.dim) throw new Error('embeddings.bin does not match embeddings.json');

  if (!RUNTIMES[backend] || (backend === 'webgpu' && !(typeof navigator !== 'undefined' && navigator.gpu && await navigator.gpu.requestAdapter().catch(() => null)))) backend = 'wasm';
  const rt = RUNTIMES[backend];
  const cfg = {
    ortUrl: new URL(rt.ort, VENDOR_BASE).href,
    mjsUrl: new URL(rt.mjs, VENDOR_BASE).href,
    wasmUrl: new URL(rt.wasm, VENDOR_BASE).href,
    wasmBytes: rt.bytes,
    modelUrl: new URL(meta.vision.file, modelBase).href,
    modelBytes: meta.vision.bytes,
    backend,
    size: meta.vision.preprocess.size,
  };

  let engine = null, worker = null, ready;
  if (typeof Worker !== 'undefined') {
    try { ({ worker, ready } = await startWorker(cfg, onProgress)); } catch (e) { worker = null; console.warn('[ondevice] worker unavailable, running on main thread:', e.message); }
  }
  if (!worker) {
    engine = await import('./engine.js');
    ready = await engine.load(cfg, onProgress);
  }
  state = {
    meta, rows, worker, engine, backend: ready.backend, inWorker: !!worker,
    offscreen: worker ? !!ready.offscreen : false, load: ready, nextId: 1, pending: new Map(),
  };
  if (worker) {
    worker.onmessage = (e) => {
      const p = state.pending.get(e.data.id);
      if (p) { state.pending.delete(e.data.id); e.data.ok ? p.resolve(e.data) : p.reject(new Error(e.data.error)); }
    };
    worker.onerror = (e) => { for (const p of state.pending.values()) p.reject(new Error(e.message || 'worker error')); state.pending.clear(); };
  }
  return state;
}

function startWorker(cfg, onProgress) {
  return new Promise((resolve, reject) => {
    let worker;
    try { worker = new Worker(WORKER_URL, { type: 'module' }); } catch (e) { reject(e); return; }
    let settled = false;
    const fail = (e) => { if (!settled) { settled = true; worker.terminate(); reject(e); } };
    worker.onerror = (e) => fail(new Error(e.message || 'worker failed to start'));
    worker.onmessageerror = () => fail(new Error('worker message error'));
    worker.onmessage = (e) => {
      const d = e.data;
      if (d.type === 'progress') { onProgress({ loaded: d.loaded, total: d.total, stage: d.stage }); return; }
      if (d.id !== 0) return;
      if (settled) return;
      settled = true;
      if (d.ok) resolve({ worker, ready: d });
      else { worker.terminate(); reject(new Error(d.error)); }
    };
    worker.postMessage({ id: 0, type: 'init', cfg });
  });
}

function call(msg, transfer) {
  return new Promise((resolve, reject) => {
    const id = state.nextId++;
    state.pending.set(id, { resolve, reject });
    state.worker.postMessage({ ...msg, id }, transfer || []);
  });
}

// ---- scoring: mirrors server/recogniser.mjs ---------------------------------------------------------------------
function softmaxScaled(sims, scale) {
  let max = -Infinity;
  for (const s of sims) if (s * scale > max) max = s * scale;
  const e = sims.map((s) => Math.exp(s * scale - max));
  const sum = e.reduce((a, b) => a + b, 0);
  return e.map((x) => x / sum);
}
const topK = (ids, probs, k) => ids.map((id, i) => ({ id, score: Math.round(probs[i] * 10000) / 10000 }))
  .sort((a, b) => b.score - a.score).slice(0, k);

function similarities(emb, from, to) {
  const { rows } = state, d = state.meta.dim;
  let n = 0;
  for (let i = 0; i < d; i++) n += emb[i] * emb[i];
  n = Math.sqrt(n) || 1;
  const out = [];
  for (let r = from; r < to; r++) {
    let s = 0;
    for (let i = 0; i < d; i++) s += rows[r * d + i] * emb[i];
    out.push(s / n);
  }
  return out;
}

export function isConfident(sorted, c) {
  const [a, b] = sorted;
  return !!a && a.score >= c.minScore && a.score - (b ? b.score : 0) >= c.minMargin;
}

// Full similarity vectors (used by the benchmark to sweep thresholds offline).
export async function embedImage(blob) {
  if (!state) throw new Error('recogniser not initialised: call init() first');
  if (!(blob instanceof Blob)) blob = new Blob([blob], { type: 'image/jpeg' });
  const pre = state.meta.vision.preprocess;
  let r;
  if (state.worker) {
    if (state.offscreen) r = await call({ type: 'embed', blob, pre });
    else {
      const t0 = performance.now();
      const data = await prepare(blob, pre);
      const prepMs = performance.now() - t0;
      r = { ...(await call({ type: 'embed-tensor', data, size: pre.size }, [data.buffer])), prepMs };
    }
  } else {
    const t0 = performance.now();
    const data = await prepare(blob, pre);
    const t1 = performance.now();
    r = { emb: await state.engine.embed(data, pre.size), prepMs: t1 - t0, runMs: performance.now() - t1 };
  }
  return r;
}

export async function scores(blob) {
  const t0 = performance.now();
  const r = await embedImage(blob);
  const { meta } = state, nw = meta.bin.wordRows, nr = meta.bin.rows;
  const wordSims = similarities(r.emb, 0, nw), colourSims = similarities(r.emb, nw, nr);
  return { wordSims, colourSims, ms: performance.now() - t0, prepMs: r.prepMs, runMs: r.runMs, wordIds: meta.words, colourIds: meta.colours };
}

export async function recognise(blob) {
  const { wordSims, colourSims, ms } = await scores(blob);
  const { meta } = state;
  const guesses = topK(meta.words, softmaxScaled(wordSims, meta.scale), 5);
  return {
    guesses,
    confident: isConfident(guesses, meta.confident),
    colours: topK(meta.colours, softmaxScaled(colourSims, meta.scale), 3),
    ms: Math.round(ms),
  };
}
