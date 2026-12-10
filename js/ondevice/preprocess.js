// Image -> normalised CHW float tensor data for the vision encoder. Runs in a worker when the browser has
// createImageBitmap + OffscreenCanvas, otherwise on the main thread (canvas + <img>).
// `pre` is embeddings.json -> vision.preprocess: { size, resizeShortEdge|null, mean[3], std[3] }.

export const canDecodeOffscreen = () =>
  typeof createImageBitmap === 'function' && typeof OffscreenCanvas !== 'undefined';

function makeCanvas(w, h) {
  if (typeof OffscreenCanvas !== 'undefined') return new OffscreenCanvas(w, h);
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  return c;
}

async function decode(blob) {
  if (typeof createImageBitmap === 'function') {
    try { return { img: await createImageBitmap(blob), w: 0, h: 0, close: true }; } catch { /* try <img> */ }
  }
  if (typeof document === 'undefined') throw new Error('cannot decode image in this context');
  const url = URL.createObjectURL(blob);
  try {
    const img = new Image();
    img.decoding = 'async';
    img.src = url;
    await img.decode();
    return { img, close: false };
  } finally { setTimeout(() => URL.revokeObjectURL(url), 0); }
}

// CLIP's own preprocessing: resize the short edge to `resizeShortEdge` with an antialiased bicubic filter (Pillow's BICUBIC,
// a = -0.5), centre-crop size x size, scale to 0..1, subtract the mean, divide by the std. The canvas's smoothing is NOT
// used for the final resize (it is a different, softer filter and moves the embedding by a few percent); the pixels are read
// back and resampled here. Big photos are first halved on the canvas until they are under 4x the target, so the read-back
// stays small (a 12 MP photo never becomes a 48 MB array). A snap from the app is already 640 px, so it is not halved.
// One float buffer is kept and reused for every photo; canvases are shrunk to 0x0 as soon as they are used so their pixels go back at once.
let outF32 = null;

function cubic(x) { // Catmull-Rom (Pillow's bicubic kernel, a = -0.5)
  x = Math.abs(x);
  if (x < 1) return ((1.5 * x - 2.5) * x) * x + 1;
  if (x < 2) return (((-0.5 * x + 2.5) * x) - 4) * x + 2;
  return 0;
}

// For each output index k in [from, from + count) of an axis resized from `srcLen` to `dstLen`: the first source index and the weights.
function axisWeights(srcLen, dstLen, from, count) {
  const scale = srcLen / dstLen, fscale = Math.max(scale, 1), support = 2 * fscale;
  const out = [];
  for (let k = from; k < from + count; k++) {
    const centre = (k + 0.5) * scale;
    const lo = Math.max(0, Math.floor(centre - support + 0.5)), hi = Math.min(srcLen, Math.floor(centre + support + 0.5));
    const w = new Float32Array(hi - lo);
    let sum = 0;
    for (let x = lo; x < hi; x++) { const v = cubic((x + 0.5 - centre) / fscale); w[x - lo] = v; sum += v; }
    for (let x = 0; x < w.length; x++) w[x] /= sum || 1;
    out.push({ lo, w });
  }
  return out;
}

// img (any size) -> Float32 [3][size*size] values 0..255, resized to rw x rh and cropped to the size x size window at (ox, oy).
function resampleBicubic(img, w, h, rw, rh, ox, oy, size) {
  let cur = img, cw = w, ch = h;
  while (cw >= size * 4 && ch >= size * 4) {
    const nw = Math.ceil(cw / 2), nh = Math.ceil(ch / 2);
    const c = makeCanvas(nw, nh);
    const g = c.getContext('2d');
    g.imageSmoothingEnabled = true; g.imageSmoothingQuality = 'high';
    g.drawImage(cur, 0, 0, cw, ch, 0, 0, nw, nh);
    if (cur !== img) { cur.width = 0; cur.height = 0; }
    cur = c; cw = nw; ch = nh;
  }
  let px;
  if (cur === img) {
    const c = makeCanvas(cw, ch);
    const g = c.getContext('2d', { willReadFrequently: true });
    g.drawImage(img, 0, 0);
    px = g.getImageData(0, 0, cw, ch).data;
    c.width = 0; c.height = 0;
  } else {
    px = cur.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, cw, ch).data;
    cur.width = 0; cur.height = 0;
  }
  // The resize is computed against the halved size: the ratio to the final size is what matters, so work in the halved image's own pixels.
  const hx = axisWeights(cw, rw, ox, size), vy = axisWeights(ch, rh, oy, size);
  const tmp = new Float32Array(ch * size * 3); // horizontal pass: ch rows x size columns x RGB
  for (let y = 0; y < ch; y++) {
    for (let k = 0; k < size; k++) {
      const { lo, w: ws } = hx[k];
      let r = 0, g = 0, b = 0;
      for (let t = 0; t < ws.length; t++) { const i = 4 * (y * cw + lo + t); r += ws[t] * px[i]; g += ws[t] * px[i + 1]; b += ws[t] * px[i + 2]; }
      const o = 3 * (y * size + k);
      tmp[o] = r; tmp[o + 1] = g; tmp[o + 2] = b;
    }
  }
  const n = size * size;
  const out = new Float32Array(3 * n);
  for (let j = 0; j < size; j++) {
    const { lo, w: ws } = vy[j];
    for (let k = 0; k < size; k++) {
      let r = 0, g = 0, b = 0;
      for (let t = 0; t < ws.length; t++) { const o = 3 * ((lo + t) * size + k); r += ws[t] * tmp[o]; g += ws[t] * tmp[o + 1]; b += ws[t] * tmp[o + 2]; }
      const i = j * size + k;
      out[i] = r; out[n + i] = g; out[2 * n + i] = b;
    }
  }
  return out; // not yet clamped: Pillow rounds and clamps to 0..255 per pass; see prepare()
}

export async function prepare(blob, pre) {
  const d = await decode(blob);
  try {
    const w = d.img.naturalWidth || d.img.width, h = d.img.naturalHeight || d.img.height;
    if (!w || !h) throw new Error('empty image');
    const { size } = pre;
    let rw = size, rh = size, ox = 0, oy = 0;
    if (pre.resizeShortEdge) {
      // CLIP style: scale the short edge to resizeShortEdge (the long edge follows, rounded down), then centre-crop size x size.
      const s = pre.resizeShortEdge;
      if (w <= h) { rw = s; rh = Math.max(s, Math.floor((s * h) / w)); } else { rh = s; rw = Math.max(s, Math.floor((s * w) / h)); }
      ox = Math.floor((rw - size) / 2); oy = Math.floor((rh - size) / 2);
    } // else squash the whole picture to size x size
    const px = resampleBicubic(d.img, w, h, rw, rh, ox, oy, size);
    const n = size * size;
    // Reuse last time's buffer unless it was transferred away (the main-thread-decode path hands it to the worker).
    const out = outF32 && outF32.length === 3 * n && outF32.buffer.byteLength ? outF32 : (outF32 = new Float32Array(3 * n));
    for (let c = 0; c < 3; c++) {
      const mean = pre.mean[c], std = pre.std[c];
      for (let i = c * n; i < (c + 1) * n; i++) {
        const v = Math.min(255, Math.max(0, Math.round(px[i]))); // the reference works on 8-bit pixels
        out[i] = (v / 255 - mean) / std;
      }
    }
    return out;
  } finally { if (d.close) d.img.close?.(); }
}
