// Vision-encoder inference with onnxruntime-web. Used inside worker.js; recogniser.js falls back to importing it on the
// main thread if module workers are unavailable. Single-threaded WASM works without cross-origin isolation.
import { fetchBytes } from './fetchcache.js';

let runs = 0, failAfter; // failAfter: test-only, makes inference throw an out-of-memory error after N runs (static-e2e)
let ort = null, session = null, inputName = '', inputFp16 = false, outputName = '', backendUsed = 'wasm', info = {};

// ---- memory trace (test-only: runs only when the page URL has ?memtrace=...; see recogniser.js) -----------------------------
// Records the size of every WebAssembly.Memory this worker creates (onnxruntime's heap) at named stages, so a benchmark can
// tell where the memory goes. Costs nothing when off. window/worker globals are touched only when cfg.trace is set.
const trace = { on: false, mems: [], log: [] };
function installTrace() {
  if (trace.on) return;
  trace.on = true;
  const Mem = WebAssembly.Memory;
  const seen = (m) => { if (m instanceof Mem && !trace.mems.includes(m)) trace.mems.push(m); return m; };
  const instantiate = WebAssembly.instantiate.bind(WebAssembly);
  WebAssembly.instantiate = async (...a) => {
    const r = await instantiate(...a);
    for (const v of Object.values((r.instance || r).exports || {})) seen(v);
    mark('wasm-instantiated');
    return r;
  };
  if (WebAssembly.instantiateStreaming) {
    const inst = WebAssembly.instantiateStreaming.bind(WebAssembly);
    WebAssembly.instantiateStreaming = async (...a) => {
      const r = await inst(...a);
      for (const v of Object.values(r.instance.exports || {})) seen(v);
      mark('wasm-instantiated');
      return r;
    };
  }
  WebAssembly.Memory = new Proxy(Mem, { construct(t, args) { return seen(new t(...args)); } });
}
const wasmMB = () => trace.mems.reduce((n, m) => n + m.buffer.byteLength, 0) / 1048576;
export function mark(stage, extra = {}) {
  if (!trace.on) return;
  trace.log.push({ stage, t: Date.now(), wasmMB: +wasmMB().toFixed(1), jsHeapMB: +((performance.memory?.usedJSHeapSize || 0) / 1048576).toFixed(1), ...extra });
}
export const traceLog = () => trace.log.slice();
// Trace-only pause after a stage so an external RSS sampler sees the settled value before the next step starts.
const settle = async (stage, extra) => { if (trace.on) { mark(stage, extra); await new Promise((r) => setTimeout(r, 250)); } };

// cfg: { ortUrl, mjsUrl, wasmUrl, wasmBytes, modelUrl, modelBytes, backend: 'wasm'|'webgpu', size }
// onProgress({ loaded, total, stage })
export async function load(cfg, onProgress = () => {}) {
  const t0 = performance.now();
  if (cfg.trace) { installTrace(); await settle('worker-start'); }
  const tune = cfg.tune || {};
  failAfter = tune.failAfter;
  if (tune.stopAt === 'start') return { backend: 'wasm', inputName: '', outputName: '', inputFp16: false };
  const parts = { wasm: [0, cfg.wasmBytes || 0], model: [0, cfg.modelBytes || 0] };
  const report = (stage) => {
    let loaded = 0, total = 0;
    for (const [l, t] of Object.values(parts)) { loaded += l; total += Math.max(t, l); }
    onProgress({ loaded, total, stage });
  };
  const track = (key) => (l, t) => { parts[key] = [l, t]; report(key === 'wasm' ? 'runtime' : 'model'); };
  report('start');
  // The model is checked against the sha256 embeddings.json records for it before it is cached or used. A mismatch usually means
  // a stale CDN/HTTP copy of the file, so it is fetched once more past every cache; if it is still wrong the load fails.
  const fetchModel = async () => {
    const key = cfg.modelUrl;
    for (let attempt = 0; ; attempt++) {
      const u = new URL(key);
      if (attempt) u.searchParams.set('r', String(Date.now()));
      try { return await fetchBytes(u.href, { declared: cfg.modelBytes, onBytes: track('model'), cacheName: cfg.cacheName, sha256: cfg.modelSha256, keyUrl: key }); }
      catch (e) {
        if (e?.code !== 'SHA_MISMATCH') throw e;
        if (attempt) throw new Error('the picture brain file on the server is out of step with its list: reload in a minute');
        parts.model = [0, cfg.modelBytes || 0];
      }
    }
  };
  let [wasmBinary, modelBytes] = await Promise.all([
    fetchBytes(cfg.wasmUrl, { declared: cfg.wasmBytes, onBytes: track('wasm'), cacheName: cfg.cacheName }),
    fetchModel(),
  ]);
  const tFetch = performance.now();
  await settle('bytes-fetched', { modelBytesHeld: modelBytes.byteLength, wasmBytesHeld: wasmBinary.byteLength });

  // Test-only stop points (tune.stopAt = bytes | import | runtime | session): measure what each load step costs by itself.
  const stopped = () => ({ backend: 'wasm', inputName: '', outputName: '', inputFp16: false, stoppedAt: tune.stopAt });
  if (tune.stopAt === 'bytes') { release(modelBytes); release(wasmBinary); return stopped(); }
  onProgress({ loaded: 1, total: 1, stage: 'starting' });
  ort = await import(cfg.ortUrl);
  await settle('ort-imported');
  if (tune.stopAt === 'import') { release(modelBytes); release(wasmBinary); return stopped(); }
  const w = ort.env.wasm;
  w.numThreads = 1;      // no SharedArrayBuffer / cross-origin isolation needed
  w.proxy = false;
  w.wasmPaths = { mjs: cfg.mjsUrl, wasm: cfg.wasmUrl };
  w.wasmBinary = wasmBinary;

  let eps = ['wasm'];
  if (cfg.backend === 'webgpu') eps = ['webgpu', 'wasm'];
  // 'basic' instead of the default 'all': the extra layout/fusion passes of 'all' keep a second copy of the weights while the
  // session is built, which raises peak memory with no accuracy or speed gain (README, Memory). enableCpuMemArena/enableMemPattern are
  // already off in onnxruntime-web unless asked for; turning them on made things worse (see README memory table).
  const opts = { executionProviders: eps, graphOptimizationLevel: 'basic', ...(tune.opts || {}) };
  if (tune.stopAt === 'runtime') { // a 1-node Identity model: starts the WASM runtime without any real model
    await ort.InferenceSession.create(Uint8Array.from(atob('CAhCBAoAEA06NwoQCgF4EgF5IghJZGVudGl0eRIBZ1oPCgF4EgoKCAgBEgQKAggBYg8KAXkSCgoICAESBAoCCAE='), (c) => c.charCodeAt(0)), opts);
    await settle('runtime-started');
    release(modelBytes); release(wasmBinary);
    return stopped();
  }
  session = await ort.InferenceSession.create(modelBytes, opts);
  // Give the JS copies of the model and the runtime back now (detaching frees the backing store at once; waiting for GC does not).
  if (!tune.noRelease) { w.wasmBinary = undefined; release(modelBytes); release(wasmBinary); modelBytes = wasmBinary = null; }
  await settle('session-created', { inputs: JSON.stringify(session.inputMetadata) });
  if (tune.stopAt === 'session') return stopped();
  backendUsed = cfg.backend === 'webgpu' ? 'webgpu' : 'wasm';
  const tSession = performance.now();

  inputName = session.inputNames[0];
  const meta = session.inputMetadata?.[0] ?? session.inputMetadata?.[inputName];
  inputFp16 = meta?.type === 'float16';
  outputName = ['image_embeds', 'pooler_output'].find((n) => session.outputNames.includes(n)) || session.outputNames[0];

  // First inference includes one-off kernel/JIT setup, so do it here with a blank image.
  const size = cfg.size;
  await embed(new Float32Array(3 * size * size), size);
  const tFirst = performance.now();
  await settle('first-run');
  info = { fetchMs: tFetch - t0, sessionMs: tSession - tFetch, firstRunMs: tFirst - tSession, totalMs: tFirst - t0 };
  return { backend: backendUsed, inputName, outputName, inputFp16, ...info };
}

// Detach an ArrayBuffer's memory immediately. transfer() where it exists, else a structured-clone transfer.
function release(u8) {
  try {
    const b = u8?.buffer;
    if (!b || b.detached) return;
    if (typeof b.transfer === 'function') b.transfer(0); else structuredClone(b, { transfer: [b] });
  } catch { /* not detachable: leave it to the GC */ }
}

function toHalf(f32) {
  // float32 -> IEEE half bits (round to nearest even), for graphs that take float16 input.
  const out = new Uint16Array(f32.length);
  const f = new Float32Array(1), u = new Uint32Array(f.buffer);
  for (let i = 0; i < f32.length; i++) {
    f[0] = f32[i];
    const x = u[0], sign = (x >>> 16) & 0x8000;
    let e = ((x >>> 23) & 0xff) - 112, m = x & 0x7fffff;
    if (e <= 0) { out[i] = e < -10 ? sign : sign | ((m | 0x800000) >> (14 - e)); }
    else if (e >= 31) out[i] = sign | 0x7c00;
    else out[i] = sign | (e << 10) | (m >> 13);
  }
  return out;
}
function fromHalf(u16) {
  const out = new Float32Array(u16.length);
  for (let i = 0; i < u16.length; i++) {
    const h = u16[i], s = h & 0x8000 ? -1 : 1, e = (h >> 10) & 0x1f, m = h & 0x3ff;
    out[i] = e === 0 ? s * 2 ** -14 * (m / 1024) : e === 31 ? (m ? NaN : s * Infinity) : s * 2 ** (e - 15) * (1 + m / 1024);
  }
  return out;
}

// data: Float32Array 3*size*size (CHW, already normalised) -> Float32Array embedding (not normalised)
export async function embed(data, size) {
  if (failAfter !== undefined && runs >= failAfter) throw new RangeError('WebAssembly.Memory(): could not allocate memory (simulated)');
  const tensor = inputFp16
    ? new ort.Tensor('float16', toHalf(data), [1, 3, size, size])
    : new ort.Tensor('float32', data, [1, 3, size, size]);
  const out = await session.run({ [inputName]: tensor });
  const t = out[outputName];
  let v = t.data;
  if (t.type === 'float16') v = fromHalf(v instanceof Uint16Array ? v : new Uint16Array(v.buffer ? v.buffer : v));
  const dim = t.dims[t.dims.length - 1];
  const emb = Float32Array.from(v.subarray ? v.subarray(0, dim) : v);
  tensor.dispose?.();
  for (const k of Object.keys(out)) out[k].dispose?.();
  mark('run', { n: ++runs });
  return emb;
}

export const engineInfo = () => ({ backend: backendUsed, ...info });
