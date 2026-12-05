// Snap & Say service worker. Registered only by the static ("local") build, so the app opens offline and can be installed.
//
// - App shell (HTML / JS / CSS / JSON / icons): NETWORK-FIRST. A fresh copy is always preferred; the cached one is used only
//   when the network fails (or is very slow), so an update is never stuck behind a stale cache.
// - The recogniser's model, its wasm runtime and the embeddings are NOT touched here: ondevice/fetchcache.js keeps them in the
//   Cache API ("snap-and-say-ondevice-m-<model hash>" and "snap-and-say-ondevice-meta-<build>"; caches of superseded models
//   are deleted when the recogniser starts). Those requests pass straight through, so nothing is stored twice.
// - Everything is relative to the worker's scope, so a sub-path deployment (/snap-and-say/) works.
// tools/build-static.mjs fills in the two placeholders below.
const VERSION = '__BUILD_VERSION__';
const PRECACHE = [/*__PRECACHE__*/];
const SHELL = `snapsay-shell-${VERSION}`;
const SCOPE = new URL(self.registration.scope);
const SLOW_MS = 4000;

const heavy = (url) => /\.(onnx|wasm|bin)$/i.test(url.pathname) || url.pathname.startsWith(SCOPE.pathname + 'model/');
const keyFor = (url) => new Request(url.origin + url.pathname); // ignore ?query so ?backend=... and ?sayTest=1 share one entry

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(SHELL);
    // One by one and forgiving: a single missing file must not stop the worker installing.
    await Promise.allSettled(PRECACHE.map(async (rel) => {
      const url = new URL(rel, SCOPE);
      const res = await fetch(url.href, { cache: 'reload' });
      if (res.ok) await cache.put(keyFor(url), res);
    }));
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    for (const k of await caches.keys()) if (k.startsWith('snapsay-shell-') && k !== SHELL) await caches.delete(k);
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET' || req.headers.has('range')) return;
  const url = new URL(req.url);
  if (url.origin !== SCOPE.origin || !url.pathname.startsWith(SCOPE.pathname)) return;
  if (heavy(url)) return; // the recogniser has its own cache
  event.respondWith(networkFirst(req, url));
});

async function networkFirst(req, url) {
  const cache = await caches.open(SHELL);
  const key = keyFor(url);
  const cached = await cache.match(key);
  try {
    const net = fetch(req, { cache: 'no-cache' });
    const res = cached ? await Promise.race([net, new Promise((_, rej) => setTimeout(() => rej(new Error('slow')), SLOW_MS))]) : await net;
    if (res.ok && res.type === 'basic') cache.put(key, res.clone()).catch(() => {});
    return res;
  } catch (e) {
    if (cached) return cached;
    if (req.mode === 'navigate') {
      const home = (await cache.match(keyFor(new URL('./', SCOPE)))) || (await cache.match(keyFor(new URL('index.html', SCOPE))));
      if (home) return home;
    }
    return Response.error();
  }
}
