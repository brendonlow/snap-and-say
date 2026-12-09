// Snap & Say server: static client, per-child profiles/album, and local zero-shot image recognition.
import http from 'node:http';
import { createReadStream } from 'node:fs';
import { mkdir, readFile, writeFile, rename, rm, stat, appendFile } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRecogniser, DEFAULT_MODEL, DEFAULT_DTYPE } from './recogniser.mjs';
import { createGrader, gradeWav, loadReadings, GraderError, MAX_WAV_BYTES, DEFAULT_GRADER_MODEL, DEFAULT_GRADER_DTYPE } from './grader.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MAX_IMAGE = 3 * 1024 * 1024;
const MAX_JSON = 16 * 1024;
const MAX_PROFILES = 50;
const DIAG_ROTATE = 1024 * 1024;
const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.webmanifest': 'application/manifest+json',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
  '.webp': 'image/webp', '.ico': 'image/x-icon', '.txt': 'text/plain; charset=utf-8', '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav', '.m4a': 'audio/mp4', '.woff2': 'font/woff2', '.map': 'application/json',
};

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

function send(res, status, body, headers = {}) {
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body));
  res.writeHead(status, {
    'Content-Type': Buffer.isBuffer(body) ? 'application/octet-stream' : 'application/json; charset=utf-8',
    'Content-Length': buf.length, 'Cache-Control': 'no-cache', ...headers,
  });
  res.end(buf);
}

// Oversized bodies are drained (discarded, up to DRAIN_CAP) before the 413 is sent, so clients see the
// response instead of a broken pipe.
const DRAIN_CAP = 64 * 1024 * 1024;
async function readBody(req, limit) {
  const chunks = [];
  let n = 0;
  for await (const c of req) {
    n += c.length;
    if (n > DRAIN_CAP) throw new HttpError(413, `Body too large (max ${limit} bytes)`);
    if (n <= limit) chunks.push(c);
  }
  if (n > limit) throw new HttpError(413, `Body too large (max ${limit} bytes)`);
  return Buffer.concat(chunks);
}

async function readJson(req) {
  const buf = await readBody(req, MAX_JSON);
  try {
    const v = JSON.parse(buf.toString('utf8') || 'null');
    if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error();
    return v;
  } catch { throw new HttpError(400, 'Body must be a JSON object'); }
}

const isJpeg = (b) => b.length > 4 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff;
const segmenter = new Intl.Segmenter('en', { granularity: 'grapheme' });
const isEmoji = (s) => typeof s === 'string' && [...segmenter.segment(s)].length === 1 && /\p{Extended_Pictographic}/u.test(s);

export async function startServer({
  port = Number(process.env.PORT) || 8211,
  host = '127.0.0.1',
  storeDir = process.env.STORE_DIR || path.join(ROOT, 'data', 'store'),
  vocabPath = process.env.VOCAB_PATH || path.join(ROOT, 'data', 'vocab.json'),
  publicDir = process.env.PUBLIC_DIR || path.join(ROOT, 'public'),
  model = process.env.MODEL || DEFAULT_MODEL,
  dtype = process.env.DTYPE || DEFAULT_DTYPE,
  speech = process.env.SPEECH !== 'off', // SPEECH=off skips loading the speech grader (POST /api/grade then answers 503)
  graderModel = process.env.GRADER_MODEL || DEFAULT_GRADER_MODEL,
  // GRADER_DTYPE: "fp16/q4f16" = encoder/decoder dtype, or a single dtype for both.
  graderDtype = process.env.GRADER_DTYPE
    ? (([e, d]) => ({ encoder_model: e, decoder_model_merged: d || e }))(process.env.GRADER_DTYPE.split('/'))
    : DEFAULT_GRADER_DTYPE,
} = {}) {
  const vocabRaw = await readFile(vocabPath);
  const vocab = JSON.parse(vocabRaw.toString('utf8'));
  const wordIds = new Set(vocab.words.map((w) => w.id));
  const langIds = new Set(vocab.languages.map((l) => l.id));
  const colourIds = new Set(vocab.colours.map((c) => c.id));

  const photosDir = path.join(storeDir, 'photos');
  const profilesFile = path.join(storeDir, 'profiles.json');
  await mkdir(photosDir, { recursive: true });
  let profiles = {};
  try { profiles = JSON.parse(await readFile(profilesFile, 'utf8')).profiles || {}; } catch { /* first run */ }

  let saveChain = Promise.resolve();
  function save() {
    saveChain = saveChain.then(async () => {
      const tmp = `${profilesFile}.${process.pid}.tmp`;
      await writeFile(tmp, JSON.stringify({ version: 1, profiles }));
      await rename(tmp, profilesFile);
    });
    return saveChain;
  }

  // Speech diagnostics from the phones: one JSON line per attempt, rotated to diag.log.1 at about 1 MB.
  const diagFile = path.join(storeDir, 'diag.log');
  let diagChain = Promise.resolve();
  function appendDiag(entry) {
    const line = JSON.stringify({ at: new Date().toISOString(), entry }) + '\n';
    diagChain = diagChain.then(async () => {
      try {
        const st = await stat(diagFile).catch(() => null);
        if (st && st.size >= DIAG_ROTATE) await rename(diagFile, `${diagFile}.1`);
        await appendFile(diagFile, line);
      } catch (e) { console.error('[snap-and-say] diag write failed:', e.message); }
    });
    return diagChain;
  }

  let recogniser = null;
  const ready = () => recogniser !== null;
  createRecogniser({ vocab, model, dtype })
    .then((r) => { recogniser = r; console.log(`[snap-and-say] model ready: ${model} (${dtype}) in ${Math.round(r.loadMs)} ms`); })
    .catch((e) => console.error('[snap-and-say] model failed to load:', e));

  // Speech grader: independent of the image recogniser. A failure here leaves everything else working.
  let grader = null;
  let graderFailed = !speech;
  if (speech) {
    loadReadings()
      .then(() => createGrader({ model: graderModel, dtype: graderDtype }))
      .then((g) => { grader = g; console.log(`[snap-and-say] speech grader ready: ${graderModel} in ${Math.round(g.loadMs)} ms`); })
      .catch((e) => { graderFailed = true; console.error('[snap-and-say] speech grader failed to load:', e); });
  }

  const getProfile = (id) => {
    const p = Object.hasOwn(profiles, id) ? profiles[id] : null;
    if (!p) throw new HttpError(404, 'Unknown profile');
    return p;
  };
  const checkWord = (id) => {
    if (typeof id !== 'string' || !wordIds.has(id)) throw new HttpError(400, 'Unknown wordId');
    return id;
  };
  const checkLang = (id) => {
    if (typeof id !== 'string' || !langIds.has(id)) throw new HttpError(400, 'Unknown language');
    return id;
  };
  const checkName = (n) => {
    if (typeof n !== 'string' || !n.trim() || [...n.trim()].length > 16) throw new HttpError(400, 'Name must be 1-16 characters');
    return n.trim();
  };
  const checkAvatar = (a) => {
    if (!isEmoji(a)) throw new HttpError(400, 'Avatar must be a single emoji');
    return a;
  };
  const summary = (p) => ({ id: p.id, name: p.name, avatar: p.avatar, lang: p.lang, createdAt: p.createdAt, foundCount: Object.keys(p.finds).length });
  const findOut = (p, wordId) => {
    const f = p.finds[wordId];
    return {
      count: f.count, firstAt: f.firstAt, lastAt: f.lastAt, stars: f.stars,
      photo: f.photoTs ? `/photos/${p.id}/${wordId}.jpg?v=${f.photoTs}` : null,
    };
  };
  const detail = (p) => {
    const finds = {};
    for (const w of Object.keys(p.finds)) finds[w] = findOut(p, w);
    return { id: p.id, name: p.name, avatar: p.avatar, lang: p.lang, createdAt: p.createdAt, finds, quests: { done: p.quests.done } };
  };
  const ensureFind = (p, wordId, now) => (p.finds[wordId] ??= { count: 0, firstAt: now, lastAt: now, stars: {}, photoTs: null });

  async function readImage(req) {
    const buf = await readBody(req, MAX_IMAGE);
    if (!isJpeg(buf)) throw new HttpError(400, 'Body must be a JPEG image');
    return buf;
  }

  async function api(req, res, url) {
    const parts = url.pathname.split('/').filter(Boolean).slice(1).map(decodeURIComponent);
    const m = req.method;
    const [a, b, c, d] = parts;

    if (a === 'health' && parts.length === 1 && m === 'GET') {
      return send(res, 200, { ok: true, model, words: vocab.words.length, ready: ready(), grader: { ready: grader !== null, model: grader ? graderModel : null } });
    }
    if (a === 'vocab' && parts.length === 1 && m === 'GET') {
      return send(res, 200, vocabRaw, { 'Content-Type': 'application/json; charset=utf-8' });
    }
    if (a === 'recognise' && parts.length === 1 && m === 'POST') {
      if (!ready()) return send(res, 503, { error: 'Model is still loading, try again in a moment' }, { 'Retry-After': '3' });
      const buf = await readImage(req);
      let out;
      try { out = await recogniser.recognise(buf); } catch (e) {
        console.error('[snap-and-say] recognise failed:', e.message);
        throw new HttpError(422, 'Could not read that image');
      }
      return send(res, 200, out);
    }
    if (a === 'grade' && parts.length === 1 && m === 'POST') {
      const lang = checkLang(url.searchParams.get('lang'));
      const word = vocab.words.find((w) => w.id === checkWord(url.searchParams.get('wordId')));
      const t = word.t?.[lang];
      if (!t) throw new HttpError(400, 'That word has no entry in that language');
      if (!grader) {
        if (graderFailed) return send(res, 503, { error: 'Speech grading is unavailable' });
        return send(res, 503, { error: 'Speech model is still loading, try again in a moment' }, { 'Retry-After': '5' });
      }
      const buf = await readBody(req, MAX_WAV_BYTES);
      try { return send(res, 200, await gradeWav(grader, buf, t, lang)); } catch (e) {
        if (e instanceof GraderError) throw new HttpError(e.status, e.message);
        console.error('[snap-and-say] grade failed:', e.message);
        throw new HttpError(500, 'Could not grade that recording');
      }
    }
    if (a === 'diag' && parts.length === 1 && m === 'POST') {
      await appendDiag(await readJson(req));
      return send(res, 200, { ok: true });
    }
    if (a === 'profiles') {
      if (parts.length === 1 && m === 'GET') return send(res, 200, Object.values(profiles).map(summary));
      if (parts.length === 1 && m === 'POST') {
        const body = await readJson(req);
        const p = { name: checkName(body.name), avatar: checkAvatar(body.avatar), lang: checkLang(body.lang) };
        if (Object.keys(profiles).length >= MAX_PROFILES) throw new HttpError(409, 'Too many profiles');
        const id = randomBytes(6).toString('hex');
        profiles[id] = { id, ...p, createdAt: new Date().toISOString(), finds: {}, quests: { done: 0 } };
        await save();
        return send(res, 201, summary(profiles[id]));
      }
      if (parts.length === 2) {
        const p = getProfile(b);
        if (m === 'GET') return send(res, 200, detail(p));
        if (m === 'PATCH') {
          const body = await readJson(req);
          const upd = {};
          if ('name' in body) upd.name = checkName(body.name);
          if ('avatar' in body) upd.avatar = checkAvatar(body.avatar);
          if ('lang' in body) upd.lang = checkLang(body.lang);
          Object.assign(p, upd);
          await save();
          return send(res, 200, summary(p));
        }
        if (m === 'DELETE') {
          delete profiles[p.id];
          await save();
          await rm(path.join(photosDir, p.id), { recursive: true, force: true });
          return send(res, 200, { ok: true });
        }
      }
      if (parts.length === 4 && c === 'finds' && m === 'POST') {
        const p = getProfile(b);
        const wordId = checkWord(d);
        const buf = (req.headers['content-length'] === '0' || (!req.headers['content-length'] && !req.headers['transfer-encoding']))
          ? Buffer.alloc(0) : await readBody(req, MAX_IMAGE);
        if (buf.length && !isJpeg(buf)) throw new HttpError(400, 'Body must be a JPEG image');
        const now = new Date().toISOString();
        const f = ensureFind(p, wordId, now);
        f.count += 1;
        f.lastAt = now;
        if (buf.length) {
          const dir = path.join(photosDir, p.id);
          await mkdir(dir, { recursive: true });
          const file = path.join(dir, `${wordId}.jpg`);
          await writeFile(`${file}.tmp`, buf);
          await rename(`${file}.tmp`, file);
          f.photoTs = Date.now();
        }
        await save();
        return send(res, 200, findOut(p, wordId));
      }
      if (parts.length === 3 && c === 'stars' && m === 'POST') {
        const p = getProfile(b);
        const body = await readJson(req);
        const wordId = checkWord(body.wordId);
        const lang = checkLang(body.lang);
        if (!Number.isInteger(body.stars) || body.stars < 0 || body.stars > 3) throw new HttpError(400, 'stars must be an integer 0-3');
        const now = new Date().toISOString();
        const isNew = !p.finds[wordId];
        const f = ensureFind(p, wordId, now);
        if (isNew) f.count = 1; // stars for a word never posted as a find still counts as found
        f.stars[lang] = Math.max(f.stars[lang] || 0, body.stars);
        await save();
        return send(res, 200, findOut(p, wordId));
      }
      if (parts.length === 3 && c === 'quests' && m === 'POST') {
        const p = getProfile(b);
        const body = await readJson(req);
        if (body.type !== 'word' && body.type !== 'colour') throw new HttpError(400, 'type must be "word" or "colour"');
        if (typeof body.target !== 'string' || !(body.type === 'word' ? wordIds : colourIds).has(body.target)) throw new HttpError(400, 'Unknown target');
        if (typeof body.ok !== 'boolean') throw new HttpError(400, 'ok must be a boolean');
        if (body.ok) { p.quests.done += 1; await save(); }
        return send(res, 200, { done: p.quests.done });
      }
    }
    throw new HttpError(404, 'Not found');
  }

  async function servePhoto(req, res, url) {
    const m = /^\/photos\/([0-9a-f]{12})\/([a-z0-9-]+)\.jpg$/.exec(url.pathname);
    if (!m) throw new HttpError(404, 'Not found');
    const [, pid, wordId] = m;
    if (!Object.hasOwn(profiles, pid) || !wordIds.has(wordId)) throw new HttpError(404, 'Not found');
    const file = path.join(photosDir, pid, `${wordId}.jpg`);
    let st;
    try { st = await stat(file); } catch { throw new HttpError(404, 'Not found'); }
    res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Content-Length': st.size, 'Cache-Control': 'no-cache' });
    if (req.method === 'HEAD') return res.end();
    createReadStream(file).pipe(res);
  }

  async function serveStatic(req, res, url) {
    let rel;
    try { rel = decodeURIComponent(url.pathname); } catch { throw new HttpError(400, 'Bad path'); }
    if (rel.includes('\0') || rel.includes('\\')) throw new HttpError(400, 'Bad path');
    if (rel.endsWith('/')) rel += 'index.html';
    const segs = rel.split('/').filter(Boolean);
    if (segs.some((s) => s === '..' || s.startsWith('.'))) throw new HttpError(404, 'Not found');
    const root = path.resolve(publicDir);
    const file = path.resolve(root, ...segs);
    if (file !== root && !file.startsWith(root + path.sep)) throw new HttpError(404, 'Not found');
    let st;
    try { st = await stat(file); } catch { throw new HttpError(404, 'Not found'); }
    if (!st.isFile()) throw new HttpError(404, 'Not found');
    const type = TYPES[path.extname(file).toLowerCase()] || 'application/octet-stream';
    // Safari will not play an <audio> clip from a server that ignores Range requests: answer a single byte range with 206.
    const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
    if (range && st.size > 0 && (range[1] || range[2])) {
      const start = range[1] ? Number(range[1]) : Math.max(0, st.size - Number(range[2]));
      const end = range[1] && range[2] ? Math.min(Number(range[2]), st.size - 1) : st.size - 1;
      if (start > end || start >= st.size) { res.writeHead(416, { 'Content-Range': `bytes */${st.size}` }); return res.end(); }
      res.writeHead(206, { 'Content-Type': type, 'Content-Length': end - start + 1, 'Content-Range': `bytes ${start}-${end}/${st.size}`, 'Accept-Ranges': 'bytes', 'Cache-Control': 'no-cache' });
      if (req.method === 'HEAD') return res.end();
      return createReadStream(file, { start, end }).pipe(res);
    }
    res.writeHead(200, { 'Content-Type': type, 'Content-Length': st.size, 'Accept-Ranges': 'bytes', 'Cache-Control': 'no-cache' });
    if (req.method === 'HEAD') return res.end();
    createReadStream(file).pipe(res);
  }

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://localhost');
      const isApi = url.pathname === '/api' || url.pathname.startsWith('/api/');
      if (isApi) return await api(req, res, url);
      if (req.method !== 'GET' && req.method !== 'HEAD') throw new HttpError(405, 'Method not allowed');
      if (url.pathname.startsWith('/photos/')) return await servePhoto(req, res, url);
      return await serveStatic(req, res, url);
    } catch (e) {
      if (res.headersSent) return res.destroy();
      const status = e instanceof HttpError ? e.status : 500;
      if (!(e instanceof HttpError)) console.error('[snap-and-say]', e);
      send(res, status, { error: e instanceof HttpError ? e.message : 'Server error' }, {});
    }
  });

  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, host, resolve); });
  const whenReady = async () => { while (!ready()) await new Promise((r) => setTimeout(r, 100)); };
  const whenGraderReady = async () => { while (!grader && !graderFailed) await new Promise((r) => setTimeout(r, 100)); return grader !== null; };
  return {
    server, port: server.address().port, whenReady, whenGraderReady,
    close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(() => r()); }),
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const s = await startServer();
  console.log(`[snap-and-say] listening on http://127.0.0.1:${s.port}`);
}
