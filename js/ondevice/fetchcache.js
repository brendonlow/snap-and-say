// Fetch a binary asset with byte-level progress, persisted in the Cache API so a second visit (and offline use) needs
// no network. Works in a window or a worker. Where the Cache API is unavailable (plain-http origins, private modes)
// it silently degrades to a normal fetch.
// Cache names: one small "meta" cache (embeddings.json / .bin, always fetched network-first so it can never go stale) and one
// cache per model build that holds the model + wasm runtime. The model cache name is derived from the model identity
// (embeddings.json model id, dtype, byte size, runtime size), so shipping a different model gives a different name and
// pruneCaches() then deletes every superseded cache (including the old "snap-and-say-ondevice-v1"): no dead 43 MB copies.
export const CACHE_PREFIX = 'snap-and-say-ondevice-';
export const META_CACHE = CACHE_PREFIX + 'meta';
export function modelCacheName(identity) {
  let h = 2166136261; // FNV-1a, 32 bit: only needs to differ between models
  for (let i = 0; i < identity.length; i++) { h ^= identity.charCodeAt(i); h = Math.imul(h, 16777619) >>> 0; }
  return `${CACHE_PREFIX}m-${h.toString(16).padStart(8, '0')}`;
}
export async function pruneCaches(keep) {
  try {
    if (typeof caches === 'undefined') return [];
    const gone = [];
    for (const k of await caches.keys()) if (k.startsWith(CACHE_PREFIX) && !keep.includes(k)) { if (await caches.delete(k)) gone.push(k); }
    return gone;
  } catch { return []; }
}

async function openCache(name) {
  try { return typeof caches !== 'undefined' ? await caches.open(name) : null; } catch { return null; }
}

// The cache key carries the declared size so a replaced file at the same URL is not served stale.
const keyFor = (url, declared) => `${url}${url.includes('?') ? '&' : '?'}sz=${declared || 0}`;

// fresh: network first (revalidated), the cached copy only when the network fails: for small files that can change at a fixed URL.
export async function fetchBytes(url, { declared = 0, onBytes, cacheName = META_CACHE, fresh = false } = {}) {
  const cache = await openCache(cacheName);
  const key = keyFor(url, declared);
  const fromCache = async () => {
    const hit = await cache.match(key);
    if (!hit) return null;
    const buf = new Uint8Array(await hit.arrayBuffer());
    onBytes?.(buf.length, buf.length, true);
    return buf;
  };
  if (cache && !fresh) {
    try {
      const hit = await fromCache();
      if (hit) return hit;
    } catch { /* fall through to network */ }
  }
  let res;
  try {
    res = await fetch(url, fresh ? { cache: 'no-cache' } : undefined);
    if (!res.ok) throw new Error(`${res.status} ${res.statusText} for ${url}`);
  } catch (e) {
    if (fresh && cache) { try { const hit = await fromCache(); if (hit) return hit; } catch { /* report the network error */ } }
    throw e;
  }
  const encoded = res.headers.get('content-encoding');
  // With content-encoding the Content-Length counts compressed bytes, which would not match what we count.
  const total = (!encoded && Number(res.headers.get('content-length'))) || declared || 0;
  let buf;
  if (res.body?.getReader) {
    // One buffer, filled as the chunks arrive (no list of chunks plus a second full-size copy). Grows only if the size was wrong.
    const reader = res.body.getReader();
    buf = new Uint8Array(total || 1 << 20);
    let loaded = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (loaded + value.length > buf.length) { const bigger = new Uint8Array(Math.max(buf.length * 2, loaded + value.length)); bigger.set(buf.subarray(0, loaded)); buf = bigger; }
      buf.set(value, loaded);
      loaded += value.length;
      onBytes?.(loaded, Math.max(total, loaded), false);
    }
    if (loaded !== buf.length) buf = buf.subarray(0, loaded);
  } else {
    buf = new Uint8Array(await res.arrayBuffer());
    onBytes?.(buf.length, buf.length, false);
  }
  if (cache) {
    try {
      const base = new URL(url, 'http://x/').pathname;
      for (const req of await cache.keys()) {
        if (new URL(req.url).pathname === base && req.url !== new URL(key, location.href).href) await cache.delete(req);
      }
      await cache.put(key, new Response(buf, { headers: { 'content-type': 'application/octet-stream' } }));
    } catch { /* quota or private mode: fine, just not cached */ }
  }
  return buf;
}
