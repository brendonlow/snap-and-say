// Camera stream + photo capture/downscale.
let stream = null;
let gen = 0;

export async function startCamera(video) {
  if (!navigator.mediaDevices?.getUserMedia) throw new Error('unavailable');
  stopCamera();
  const my = ++gen;
  const s = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: 'environment' } }, audio: false });
  if (my !== gen) { s.getTracks().forEach((t) => t.stop()); throw new Error('cancelled'); }
  stream = s;
  video.srcObject = s;
  video.muted = true;
  try { await video.play(); } catch { /* autoplay attr covers it */ }
}

export function stopCamera() {
  gen++;
  if (stream) stream.getTracks().forEach((t) => t.stop());
  stream = null;
}

const MAX = 640;

// source: <video>, <img> or ImageBitmap. grab() is the synchronous part (draw the downscaled frame), encode() the asynchronous JPEG
// encode. The snap screen shows the grabbed canvas at once and encodes behind it; capture() does both for everything else.
export function grab(source) {
  const w = source.videoWidth || source.naturalWidth || source.width;
  const hgt = source.videoHeight || source.naturalHeight || source.height;
  if (!w || !hgt) throw new Error('empty frame');
  const k = Math.min(1, MAX / Math.max(w, hgt));
  const c = document.createElement('canvas');
  c.width = Math.max(1, Math.round(w * k));
  c.height = Math.max(1, Math.round(hgt * k));
  c.getContext('2d').drawImage(source, 0, 0, c.width, c.height);
  return c;
}

// Returns { blob, url }.
export function encode(c) {
  return new Promise((resolve, reject) => {
    c.toBlob((blob) => {
      if (!blob) return reject(new Error('encode failed'));
      resolve({ blob, url: URL.createObjectURL(blob) });
    }, 'image/jpeg', 0.8);
  });
}

export function capture(source) {
  try { return encode(grab(source)); } catch (e) { return Promise.reject(e); }
}

export function fileToImage(file) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => { resolve(img); setTimeout(() => URL.revokeObjectURL(url), 5000); };
    img.onerror = () => reject(new Error('bad image'));
    img.src = url;
  });
}
