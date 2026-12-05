// Fetch a binary asset with byte-level progress, persisted in the Cache API so a second visit (and offline use) needs
// no network. Works in a window or a worker. Where the Cache API is unavailable (plain-http origins, private modes)
// it silently degrades to a normal fetch.
export const CACHE_NAME = 'snap-and-say-ondevice-v1';

async function openCache() {
  try { return typeof caches !== 'undefined' ? await caches.open(CACHE_NAME) : null; } catch { return null; }
}

// The cache key carries the declared size so a replaced file at the same URL is not served stale.
const keyFor = (url, declared) => `${url}${url.includes('?') ? '&' : '?'}sz=${declared || 0}`;

export async function fetchBytes(url, { declared = 0, onBytes } = {}) {
  const cache = await openCache();
  const key = keyFor(url, declared);
  if (cache) {
    try {
      const hit = await cache.match(key);
      if (hit) {
        const buf = new Uint8Array(await hit.arrayBuffer());
        onBytes?.(buf.length, buf.length, true);
        return buf;
      }
    } catch { /* fall through to network */ }
  }
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${res.status} ${res.statusText} for ${url}`);
  const encoded = res.headers.get('content-encoding');
  // With content-encoding the Content-Length counts compressed bytes, which would not match what we count.
  const total = (!encoded && Number(res.headers.get('content-length'))) || declared || 0;
  let buf;
  if (res.body?.getReader) {
    const reader = res.body.getReader();
    const chunks = [];
    let loaded = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      loaded += value.length;
      onBytes?.(loaded, Math.max(total, loaded), false);
    }
    buf = new Uint8Array(loaded);
    let o = 0;
    for (const c of chunks) { buf.set(c, o); o += c.length; }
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
