// Snap & Say service worker. Registered only by the static ("local") build, so the app opens offline and can be installed.
//
// - App shell (HTML / JS / CSS / JSON / icons): NETWORK-FIRST. A fresh copy is always preferred; the cached one is used only
//   when the network fails (or is very slow), so an update is never stuck behind a stale cache.
// - The recogniser's model, its wasm runtime and the embeddings are NOT touched here: ondevice/fetchcache.js keeps them in the
//   Cache API ("snap-and-say-ondevice-m-<model hash>" and "snap-and-say-ondevice-meta-<build>"; caches of superseded models
//   are deleted when the recogniser starts). Those requests pass straight through, so nothing is stored twice.
// - Voice clips (audio/<lang>/<hash>.m4a, Nepali today): CACHE-FIRST in their own cache. File names are a hash of the spoken text, so a
//   cached clip is never stale. They are NOT precached: speech.js sends a 'warm-audio' message when a Nepali profile is active and the
//   clips are fetched in the background, two at a time. Safari asks for media with Range headers, so a cached (or freshly fetched) full
//   200 response is answered as a proper 206 with Content-Range, or the <audio> element would not play it.
// - Everything is relative to the worker's scope, so a sub-path deployment (/snap-and-say/) works.
// tools/build-static.mjs fills in the two placeholders below.
const VERSION = 'abb3323d0c50';
const PRECACHE = ["./", "config.js", "data/NOTICE.txt", "data/readings-yue.json", "data/readings-zh.json", "data/vocab.json", "icons/icon-152.png", "icons/icon-167.png", "icons/icon-180.png", "icons/icon-192.png", "icons/icon-512.png", "index.html", "js/api.js", "js/app.js", "js/camera.js", "js/diag.js", "js/listen.js", "js/local-api.js", "js/model-status.js", "js/modelbar.js", "js/ondevice/engine.js", "js/ondevice/fetchcache.js", "js/ondevice/preprocess.js", "js/ondevice/recogniser.js", "js/ondevice/worker.js", "js/quests.js", "js/recorder-worklet.js", "js/recorder.js", "js/router.js", "js/score.js", "js/screens-about.js", "js/screens-album.js", "js/screens-profile.js", "js/screens-quests.js", "js/screens-say.js", "js/screens-snap.js", "js/screens-speechcheck.js", "js/speech.js", "js/state.js", "js/ui.js", "manifest.webmanifest", "styles.css", "vendor/README.md", "vendor/ort/LICENSE", "vendor/ort/ThirdPartyNotices.txt", "vendor/ort/ort-wasm-simd-threaded.mjs", "vendor/ort/ort.wasm.min.mjs"];
const SHELL = `snapsay-shell-${VERSION}`;
const AUDIO = 'snapsay-audio-v1'; // content-addressed, so it is not tied to the build version
const SCOPE = new URL(self.registration.scope);
const SLOW_MS = 4000;
const isClip = (url) => url.pathname.startsWith(SCOPE.pathname + 'audio/') && url.pathname.endsWith('.m4a');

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
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== SCOPE.origin || !url.pathname.startsWith(SCOPE.pathname)) return;
  if (isClip(url)) { event.respondWith(clipFirst(req, url)); return; }
  if (req.headers.has('range')) return;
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

// ---- voice clips ----
const keyOf = (url) => new Request(url.origin + url.pathname);

async function fetchClip(url) {
  const cache = await caches.open(AUDIO);
  const hit = await cache.match(keyOf(url));
  if (hit) return hit;
  const res = await fetch(url.origin + url.pathname); // the whole file, never a partial one: that is what gets cached
  if (res.ok && res.status === 200) await cache.put(keyOf(url), res.clone());
  return res;
}

async function clipFirst(req, url) {
  let res;
  try { res = await fetchClip(url); } catch { return Response.error(); }
  const range = req.headers.get('range');
  if (!range || !res.ok || res.status !== 200) return res;
  return sliceResponse(res, range);
}

// Turn a full 200 into the 206 (or 416) a Range request needs. Supports "bytes=a-b", "bytes=a-" and "bytes=-n".
async function sliceResponse(res, range) {
  const buf = await res.arrayBuffer();
  const size = buf.byteLength;
  const type = res.headers.get('content-type');
  const base = { 'Content-Type': !type || /octet-stream/.test(type) ? 'audio/mp4' : type, 'Accept-Ranges': 'bytes' };
  const m = /^bytes=(\d*)-(\d*)$/.exec(range.trim());
  if (!m || (!m[1] && !m[2])) return new Response(buf, { status: 200, headers: { ...base, 'Content-Length': String(size) } });
  let start = m[1] ? Number(m[1]) : Math.max(0, size - Number(m[2]));
  let end = m[1] && m[2] ? Math.min(Number(m[2]), size - 1) : size - 1;
  if (start >= size || start > end) return new Response(null, { status: 416, headers: { ...base, 'Content-Range': `bytes */${size}` } });
  const body = buf.slice(start, end + 1);
  return new Response(body, { status: 206, headers: { ...base, 'Content-Range': `bytes ${start}-${end}/${size}`, 'Content-Length': String(body.byteLength) } });
}

// speech.js: { type: 'warm-audio', lang, base, urls } -> cache every clip of that language (and forget this language's old ones).
self.addEventListener('message', (event) => {
  const d = event.data;
  if (!d || d.type !== 'warm-audio' || !Array.isArray(d.urls)) return;
  event.waitUntil(warmClips(d.urls.map((u) => new URL(u, SCOPE)).filter((u) => u.origin === SCOPE.origin && isClip(u))));
});

async function warmClips(urls) {
  const cache = await caches.open(AUDIO);
  const wanted = new Set(urls.map((u) => keyOf(u).url));
  const dirs = new Set(urls.map((u) => u.pathname.slice(0, u.pathname.lastIndexOf('/') + 1)));
  for (const k of await cache.keys()) {
    const u = new URL(k.url);
    if (dirs.has(u.pathname.slice(0, u.pathname.lastIndexOf('/') + 1)) && !wanted.has(k.url)) await cache.delete(k);
  }
  const todo = [];
  for (const u of urls) if (!(await cache.match(keyOf(u)))) todo.push(u);
  const worker = async () => {
    for (let u = todo.shift(); u; u = todo.shift()) {
      try {
        const res = await fetch(u.origin + u.pathname);
        if (res.ok && res.status === 200) await cache.put(keyOf(u), res);
      } catch { return; } // offline or the host is unhappy: stop quietly, the next visit tries again
    }
  };
  await Promise.all([worker(), worker()]);
}
