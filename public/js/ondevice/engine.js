// Vision-encoder inference with onnxruntime-web. Used inside worker.js; recogniser.js falls back to importing it on the
// main thread if module workers are unavailable. Single-threaded WASM works without cross-origin isolation.
import { fetchBytes } from './fetchcache.js';

let ort = null, session = null, inputName = '', inputFp16 = false, outputName = '', backendUsed = 'wasm', info = {};

// cfg: { ortUrl, mjsUrl, wasmUrl, wasmBytes, modelUrl, modelBytes, backend: 'wasm'|'webgpu', size }
// onProgress({ loaded, total, stage })
export async function load(cfg, onProgress = () => {}) {
  const t0 = performance.now();
  const parts = { wasm: [0, cfg.wasmBytes || 0], model: [0, cfg.modelBytes || 0] };
  const report = (stage) => {
    let loaded = 0, total = 0;
    for (const [l, t] of Object.values(parts)) { loaded += l; total += Math.max(t, l); }
    onProgress({ loaded, total, stage });
  };
  const track = (key) => (l, t) => { parts[key] = [l, t]; report(key === 'wasm' ? 'runtime' : 'model'); };
  report('start');
  const [wasmBinary, modelBytes] = await Promise.all([
    fetchBytes(cfg.wasmUrl, { declared: cfg.wasmBytes, onBytes: track('wasm') }),
    fetchBytes(cfg.modelUrl, { declared: cfg.modelBytes, onBytes: track('model') }),
  ]);
  const tFetch = performance.now();

  onProgress({ loaded: 1, total: 1, stage: 'starting' });
  ort = await import(cfg.ortUrl);
  const w = ort.env.wasm;
  w.numThreads = 1;      // no SharedArrayBuffer / cross-origin isolation needed
  w.proxy = false;
  w.wasmPaths = { mjs: cfg.mjsUrl, wasm: cfg.wasmUrl };
  w.wasmBinary = wasmBinary;

  let eps = ['wasm'];
  if (cfg.backend === 'webgpu') eps = ['webgpu', 'wasm'];
  const opts = { executionProviders: eps, graphOptimizationLevel: 'all' };
  session = await ort.InferenceSession.create(modelBytes, opts);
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
  info = { fetchMs: tFetch - t0, sessionMs: tSession - tFetch, firstRunMs: tFirst - tSession, totalMs: tFirst - t0 };
  return { backend: backendUsed, inputName, outputName, inputFp16, ...info };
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
  return emb;
}

export const engineInfo = () => ({ backend: backendUsed, ...info });
