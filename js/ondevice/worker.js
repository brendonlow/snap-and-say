// Module worker: owns the ONNX session so inference never blocks the UI thread.
// Messages in:  { id, type:'init', cfg } | { id, type:'embed', blob, pre } | { id, type:'embed-tensor', data, size }
// Messages out: { type:'progress', ... } | { id, ok:true, ... } | { id, ok:false, error }
import { load, embed, traceLog } from './engine.js';
import { prepare, canDecodeOffscreen } from './preprocess.js';

self.onmessage = async (e) => {
  const { id, type } = e.data;
  try {
    if (type === 'init') {
      const r = await load(e.data.cfg, (p) => self.postMessage({ type: 'progress', ...p }));
      self.postMessage({ id, ok: true, ...r, offscreen: canDecodeOffscreen() });
    } else if (type === 'embed') {
      const t0 = performance.now();
      const data = await prepare(e.data.blob, e.data.pre);
      const t1 = performance.now();
      const emb = await embed(data, e.data.pre.size);
      self.postMessage({ id, ok: true, emb, prepMs: t1 - t0, runMs: performance.now() - t1 }, [emb.buffer]);
    } else if (type === 'trace') {
      self.postMessage({ id, ok: true, log: traceLog() });
    } else if (type === 'embed-tensor') {
      const t1 = performance.now();
      const emb = await embed(e.data.data, e.data.size);
      self.postMessage({ id, ok: true, emb, prepMs: 0, runMs: performance.now() - t1 }, [emb.buffer]);
    }
  } catch (err) {
    self.postMessage({ id, ok: false, error: String(err?.message || err) });
  }
};
