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

// Draw the source rectangle into a size x size canvas. Big photos are halved repeatedly first so every output pixel
// averages a full neighbourhood (a single drawImage from 4000 px aliases on some mobile browsers).
// One output canvas and one float buffer are kept and reused for every photo (a new canvas + 3 MB array per snap is what
// made the heap creep). Intermediate half-size canvases are shrunk to 0x0 as soon as they are used so their pixels go back at once.
let outCanvas = null, outCtx = null, outSize = 0, outF32 = null;

function resample(img, sx, sy, sw, sh, size) {
  let cur = img, cx = sx, cy = sy, cw = sw, ch = sh;
  while (cw >= size * 4 && ch >= size * 4) {
    const nw = Math.ceil(cw / 2), nh = Math.ceil(ch / 2);
    const c = makeCanvas(nw, nh);
    const g = c.getContext('2d');
    g.imageSmoothingEnabled = true; g.imageSmoothingQuality = 'high';
    g.drawImage(cur, cx, cy, cw, ch, 0, 0, nw, nh);
    if (cur !== img) { cur.width = 0; cur.height = 0; }
    cur = c; cx = 0; cy = 0; cw = nw; ch = nh;
  }
  if (!outCanvas || outSize !== size) {
    outCanvas = makeCanvas(size, size);
    outCtx = outCanvas.getContext('2d', { willReadFrequently: true });
    outSize = size;
  }
  outCtx.imageSmoothingEnabled = true; outCtx.imageSmoothingQuality = 'high';
  outCtx.clearRect(0, 0, size, size);
  outCtx.drawImage(cur, cx, cy, cw, ch, 0, 0, size, size);
  if (cur !== img) { cur.width = 0; cur.height = 0; }
  return outCtx.getImageData(0, 0, size, size).data;
}

export async function prepare(blob, pre) {
  const d = await decode(blob);
  try {
    const w = d.img.naturalWidth || d.img.width, h = d.img.naturalHeight || d.img.height;
    if (!w || !h) throw new Error('empty image');
    const { size } = pre;
    let sx = 0, sy = 0, sw = w, sh = h;
    if (pre.resizeShortEdge) {
      // CLIP style: scale the short edge to resizeShortEdge, then centre-crop a size x size square.
      const side = Math.min(w, h) * (size / pre.resizeShortEdge);
      sw = sh = side; sx = (w - side) / 2; sy = (h - side) / 2;
    } // else squash the whole picture to size x size (SigLIP)
    const px = resample(d.img, sx, sy, sw, sh, size);
    const n = size * size;
    // Reuse last time's buffer unless it was transferred away (the main-thread-decode path hands it to the worker).
    const out = outF32 && outF32.length === 3 * n && outF32.buffer.byteLength ? outF32 : (outF32 = new Float32Array(3 * n));
    const [mr, mg, mb] = pre.mean, [sr, sg, sb] = pre.std;
    for (let i = 0; i < n; i++) {
      out[i] = (px[4 * i] / 255 - mr) / sr;
      out[n + i] = (px[4 * i + 1] / 255 - mg) / sg;
      out[2 * n + i] = (px[4 * i + 2] / 255 - mb) / sb;
    }
    return out;
  } finally { if (d.close) d.img.close?.(); }
}
