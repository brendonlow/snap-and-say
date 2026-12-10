// On-device recogniser: same result shape as the server's POST /api/recognise, computed in the browser.
//   import { init, recognise, status } from './ondevice/recogniser.js';
//   await init({ onProgress: ({ loaded, total, stage }) => ... });
//   const { guesses, confident, colours, ms } = await recognise(jpegBlob);
//
// Only the VISION encoder runs here. Word/colour text embeddings were precomputed on the Mac
// (tools/build-embeddings.mjs -> model/embeddings.{bin,json}). Everything loads by URLs relative to this file, so it
// works from any subpath; nothing is fetched from a CDN or Hugging Face.
import { fetchBytes, sha256Hex, CACHE_PREFIX, META_CACHE, modelCacheName, pruneCaches } from './fetchcache.js';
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
let lastOpts = null;     // what init() was called with, so a suspended recogniser can wake itself up
let hideTimer = 0;
const HIDDEN_RELEASE_MS = 30000;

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
  lastOpts = { modelBase: opts.modelBase, backend: opts.backend };
  if (!initPromise) {
    initPromise = doInit(opts).catch((e) => { initPromise = null; throw e; });
  }
  return initPromise.then(() => { opts.onProgress?.({ loaded: 1, total: 1, stage: 'ready' }); return status(); });
}

async function buildTag() {
  try {
    const r = await fetch(new URL('../../version.json', import.meta.url), { cache: 'no-cache' });
    const v = r.ok ? await r.json() : null;
    return v && typeof v.hash === 'string' && /^\w{4,}$/.test(v.hash) ? v.hash : null;
  } catch { return null; }
}

// embeddings.bin, checked against the sha256 in embeddings.json: a file from another model has the same size and would score
// garbage with no error. On a mismatch the cached copy is dropped and the file re-fetched past every cache; if it is still
// wrong the app says so (retry card) instead of quietly asking every child to pick from a list.
async function loadRows(meta, modelBase, metaCache, fresh) {
  const want = meta.bin.sha256;
  const canHash = !!(want && typeof crypto !== 'undefined' && crypto.subtle);
  for (let attempt = 0; attempt < 2; attempt++) {
    const u = new URL(meta.bin.file, modelBase);
    u.searchParams.set('v', want ? want.slice(0, 16) : (meta.vocabHash || '0'));
    if (attempt) u.searchParams.set('r', String(Date.now())); // past CDN / HTTP caches
    const bytes = await fetchBytes(u.href, { cacheName: metaCache, fresh: fresh || attempt > 0 });
    if (!canHash || (await sha256Hex(bytes)).startsWith(want.slice(0, 32))) {
      const rows = new Float32Array(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
      if (rows.length !== meta.bin.rows * meta.dim) throw new Error('embeddings.bin does not match embeddings.json');
      return rows;
    }
    try { await caches.delete(metaCache); } catch { /* ignore */ }
  }
  throw new Error('embeddings.bin does not belong to this model (stale file on the server): reload in a minute');
}

// The model's URL carries the first 16 hex digits of its sha256, so an HTTP/CDN cache can never answer with another file.
function modelUrl(meta, modelBase) {
  const u = new URL(meta.vision.file, modelBase);
  if (meta.vision.sha256) u.searchParams.set('v', meta.vision.sha256.slice(0, 16));
  return u.href;
}

async function doInit({ onProgress = () => {}, modelBase = MODEL_BASE, backend = 'wasm' } = {}) {
  modelBase = new URL(modelBase, location.href);
  // embeddings.json / .bin are small but can change at a fixed URL, so their cache is tied to the build: version.json (written by
  // tools/build-static.mjs, revalidated, and served offline by the service worker) names it. A new deploy therefore re-reads
  // them once; between deploys a reload makes no request for them. Where there is no version.json (dev server) they are
  // simply fetched network-first.
  const tag = await buildTag();
  const metaCache = tag ? `${CACHE_PREFIX}meta-${tag}` : META_CACHE;
  const metaBytes = await fetchBytes(new URL('embeddings.json', modelBase).href, { cacheName: metaCache, fresh: !tag });
  const meta = JSON.parse(new TextDecoder().decode(metaBytes));

  if (!RUNTIMES[backend] || (backend === 'webgpu' && !(typeof navigator !== 'undefined' && navigator.gpu && await navigator.gpu.requestAdapter().catch(() => null)))) backend = 'wasm';
  const rt = RUNTIMES[backend];
  // One cache per model build; everything else this app cached for the recogniser earlier (older models) is deleted.
  // The identity includes the vision file's sha256: a model is only ever stored under (and read back from) the cache that
  // belongs to the embeddings.json that names it, so a model and embeddings from two different builds are never paired.
  const cacheName = modelCacheName(`${meta.model}|${meta.vision.file}|${meta.vision.dtype}|${meta.vision.sha256 || ''}|${meta.vision.bytes}|${rt.wasm}|${rt.bytes}`);
  await pruneCaches([metaCache, cacheName]);
  const rows = await loadRows(meta, modelBase, metaCache, !tag);

  const cfg = {
    ortUrl: new URL(rt.ort, VENDOR_BASE).href,
    mjsUrl: new URL(rt.mjs, VENDOR_BASE).href,
    wasmUrl: new URL(rt.wasm, VENDOR_BASE).href,
    wasmBytes: rt.bytes,
    modelUrl: modelUrl(meta, modelBase),
    modelBytes: meta.vision.bytes,
    modelSha256: meta.vision.sha256 || '',
    backend,
    cacheName,
    size: meta.vision.preprocess.size,
  };

  // Test-only: ?memtrace=1 records WASM memory per stage; ?memtrace={"tune":{...}} also overrides session options (see engine.js).
  try {
    const mt = new URLSearchParams(location.search).get('memtrace');
    if (mt) { cfg.trace = true; const o = mt.startsWith('{') ? JSON.parse(mt) : {}; if (o.tune) { cfg.tune = o.tune; if (o.tune.modelUrl) { cfg.modelUrl = new URL(o.tune.modelUrl, location.href).href; cfg.modelSha256 = ''; } } }
  } catch { /* ignore a malformed test parameter */ }

  let engine = null, worker = null, ready;
  if (typeof Worker !== 'undefined') {
    try { ({ worker, ready } = await startWorker(cfg, onProgress)); } catch (e) { worker = null; console.warn('[ondevice] worker unavailable, running on main thread:', e.message); }
  }
  if (!worker) {
    engine = await import('./engine.js');
    ready = await engine.load(cfg, onProgress);
  }
  watchVisibility();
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

// Give the memory back: WebAssembly memory never shrinks, so the only way to free the ~150 MB the runtime holds is to end the
// worker. The next recognise() wakes it again (the model comes from the Cache API, about a second). Called automatically after
// the page has been hidden for HIDDEN_RELEASE_MS; a phone that jetsams tabs kills the biggest background tab first.
export function suspend() {
  if (!state?.worker) return false; // nothing to free (or running on the main thread)
  const { worker, pending } = state;
  worker.terminate();
  for (const p of pending.values()) p.reject(new Error('recogniser suspended'));
  state = null; initPromise = null;
  return true;
}

let watching = false;
function watchVisibility() {
  if (watching || typeof document === 'undefined') return;
  watching = true;
  document.addEventListener('visibilitychange', () => {
    clearTimeout(hideTimer);
    if (document.hidden) hideTimer = setTimeout(() => { if (document.hidden && !state?.pending.size) suspend(); }, HIDDEN_RELEASE_MS);
  });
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

// Test-only (see ?memtrace): the worker's per-stage WASM memory log.
export async function traceLog() {
  if (!state) return [];
  return state.worker ? (await call({ type: 'trace' })).log : (await import('./engine.js')).traceLog();
}

export function isConfident(sorted, c) {
  const [a, b] = sorted;
  return !!a && a.score >= c.minScore && a.score - (b ? b.score : 0) >= c.minMargin;
}

// Full similarity vectors (used by the benchmark to sweep thresholds offline).
export async function embedImage(blob) {
  if (!state) {
    if (!lastOpts) throw new Error('recogniser not initialised: call init() first');
    await init(lastOpts); // woke up after suspend()
  }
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
