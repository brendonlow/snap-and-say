import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm, access, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import { startServer } from '../server/server.mjs';
import { synthWav, wavFromFloat, VOICES } from './speech-synth.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const VOCAB = path.join(HERE, 'fixtures', 'vocab.json');
const REAL_VOCAB = path.join(HERE, '..', 'data', 'vocab.json');
let srv, base, tmp, jpeg, gsrv, gbase, earlyStatus, earlyBody;

// Raw request so we can send un-normalised paths such as /../ and %2e%2e.
function raw(pathStr, method = 'GET') {
  return new Promise((resolve) => {
    const s = net.connect(srv.port, '127.0.0.1', () => s.write(`${method} ${pathStr} HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n`));
    let data = '';
    s.on('data', (d) => (data += d));
    s.on('close', () => resolve({ status: Number(data.split(' ')[1]), body: data.split('\r\n\r\n')[1] || '' }));
  });
}
const j = async (p, opts) => {
  const r = await fetch(base + p, opts);
  const text = await r.text();
  let body; try { body = JSON.parse(text); } catch { body = text; }
  return { status: r.status, body, headers: r.headers };
};
const post = (p, obj, method = 'POST') => j(p, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(obj) });
const postJpeg = (p, buf) => j(p, { method: 'POST', headers: { 'Content-Type': 'image/jpeg' }, body: buf });

before(async () => {
  tmp = await mkdtemp(path.join(tmpdir(), 'snap-test-'));
  await mkdir(path.join(tmp, 'public', 'sub'), { recursive: true });
  await writeFile(path.join(tmp, 'public', 'index.html'), '<h1>hi</h1>');
  await writeFile(path.join(tmp, 'public', 'app.js'), 'export {}');
  await writeFile(path.join(tmp, 'secret.txt'), 'nope');
  srv = await startServer({ port: 0, storeDir: path.join(tmp, 'store'), vocabPath: VOCAB, publicDir: path.join(tmp, 'public'), speech: false });
  base = `http://127.0.0.1:${srv.port}`;
  await srv.whenReady();
  jpeg = await sharp({ create: { width: 320, height: 240, channels: 3, background: '#d33' } }).jpeg().toBuffer();

  // Second server on the real vocab with the speech grader loaded (the fixture vocab has placeholder words).
  gsrv = await startServer({ port: 0, storeDir: path.join(tmp, 'store-grade'), vocabPath: REAL_VOCAB, publicDir: path.join(tmp, 'public') });
  gbase = `http://127.0.0.1:${gsrv.port}`;
  const early = await fetch(`${gbase}/api/grade?lang=en&wordId=spoon`, { method: 'POST', body: wavFromFloat(new Float32Array(16000)) });
  earlyStatus = early.status; // still loading: the model takes seconds to load, a request right now must get 503
  earlyBody = await early.json();
});
after(async () => { await srv.close(); await gsrv.close(); await rm(tmp, { recursive: true, force: true }); });

test('health and vocab', async () => {
  const h = await j('/api/health');
  assert.equal(h.status, 200);
  assert.equal(h.body.ok, true);
  assert.equal(h.body.ready, true);
  assert.equal(h.body.words, 22);
  assert.equal(typeof h.body.model, 'string');
  const v = await fetch(base + '/api/vocab');
  assert.equal(await v.text(), await readFile(VOCAB, 'utf8'));
});

test('static files, content types, no-cache, traversal', async () => {
  const idx = await fetch(base + '/');
  assert.equal(idx.status, 200);
  assert.match(idx.headers.get('content-type'), /text\/html/);
  assert.equal(idx.headers.get('cache-control'), 'no-cache');
  const js = await fetch(base + '/app.js');
  assert.match(js.headers.get('content-type'), /text\/javascript/);
  assert.equal((await fetch(base + '/nope.css')).status, 404);
  for (const p of ['/../secret.txt', '/%2e%2e/secret.txt', '/..%2fsecret.txt', '/sub/../../secret.txt', '/%00', '/.env', '/..%5csecret.txt']) {
    const r = await raw(p);
    assert.ok([400, 404].includes(r.status), `${p} -> ${r.status}`);
    assert.ok(!r.body.includes('nope'), p);
  }
  assert.equal((await j('/api/nothing')).status, 404);
});

test('profile lifecycle and validation', async () => {
  const bad = [
    { name: '', avatar: '🦖', lang: 'zh' }, { name: 'x'.repeat(17), avatar: '🦖', lang: 'zh' },
    { name: 'Kit', avatar: 'ab', lang: 'zh' }, { name: 'Kit', avatar: '🦖', lang: 'xx' }, { name: 5, avatar: '🦖', lang: 'zh' },
  ];
  for (const b of bad) assert.equal((await post('/api/profiles', b)).status, 400, JSON.stringify(b));
  assert.equal((await j('/api/profiles', { method: 'POST', body: 'not json' })).status, 400);

  const c = await post('/api/profiles', { name: 'Kit', avatar: '🦖', lang: 'zh' });
  assert.equal(c.status, 201);
  const id = c.body.id;
  assert.match(id, /^[0-9a-f]{12}$/);
  assert.equal(c.body.foundCount, 0);
  assert.ok(!Number.isNaN(Date.parse(c.body.createdAt)));
  assert.ok((await j('/api/profiles')).body.some((p) => p.id === id));

  const p = await post(`/api/profiles/${id}`, { name: 'Kat', lang: 'es' }, 'PATCH');
  assert.equal(p.status, 200);
  assert.equal(p.body.name, 'Kat');
  assert.equal(p.body.lang, 'es');
  assert.equal((await post(`/api/profiles/${id}`, { lang: 'nope' }, 'PATCH')).status, 400);

  const d = await j(`/api/profiles/${id}`);
  assert.deepEqual(d.body.finds, {});
  assert.deepEqual(d.body.quests, { done: 0 });

  // finds + photos
  assert.equal((await postJpeg(`/api/profiles/${id}/finds/notaword`, jpeg)).status, 400);
  assert.equal((await postJpeg(`/api/profiles/${id}/finds/..%2f..%2fx`, jpeg)).status, 400);
  assert.equal((await postJpeg(`/api/profiles/ffffffffffff/finds/cat`, jpeg)).status, 404);
  assert.equal((await postJpeg(`/api/profiles/${id}/finds/cat`, Buffer.from('GIF89a nope not jpeg'))).status, 400);
  const f1 = await j(`/api/profiles/${id}/finds/cat`, { method: 'POST' });
  assert.equal(f1.status, 200);
  assert.equal(f1.body.count, 1);
  assert.equal(f1.body.photo, null);
  const f2 = await postJpeg(`/api/profiles/${id}/finds/cat`, jpeg);
  assert.equal(f2.body.count, 2);
  assert.match(f2.body.photo, new RegExp(`^/photos/${id}/cat\\.jpg\\?v=\\d+$`));
  const ph = await fetch(base + f2.body.photo);
  assert.equal(ph.status, 200);
  assert.equal(ph.headers.get('content-type'), 'image/jpeg');
  assert.deepEqual(Buffer.from(await ph.arrayBuffer()), jpeg);
  assert.equal((await postJpeg(`/api/profiles/${id}/finds/dog`, Buffer.alloc(3 * 1024 * 1024 + 10, 0xff))).status, 413);

  // photo path safety
  for (const bad of [`/photos/${id}/dog.jpg`, `/photos/${id}/../ffffffffffff/cat.jpg`, `/photos/${id}/notaword.jpg`, '/photos/ffffffffffff/cat.jpg', `/photos/..%2f/x.jpg`, `/photos/${id}/%2e%2e%2fprofiles.json`]) {
    const r = await raw(bad);
    assert.ok([400, 404].includes(r.status), `${bad} -> ${r.status}`);
  }

  // stars keep the max
  const s1 = await post(`/api/profiles/${id}/stars`, { wordId: 'cat', lang: 'es', stars: 2 });
  assert.equal(s1.body.stars.es, 2);
  const s2 = await post(`/api/profiles/${id}/stars`, { wordId: 'cat', lang: 'es', stars: 1 });
  assert.equal(s2.body.stars.es, 2);
  assert.equal((await post(`/api/profiles/${id}/stars`, { wordId: 'cat', lang: 'es', stars: 4 })).status, 400);
  assert.equal((await post(`/api/profiles/${id}/stars`, { wordId: 'zzz', lang: 'es', stars: 1 })).status, 400);
  assert.equal((await post(`/api/profiles/${id}/stars`, { wordId: 'cat', lang: 'xx', stars: 1 })).status, 400);

  // quests
  assert.deepEqual((await post(`/api/profiles/${id}/quests`, { type: 'word', target: 'cat', ok: true })).body, { done: 1 });
  assert.deepEqual((await post(`/api/profiles/${id}/quests`, { type: 'colour', target: 'red', ok: false })).body, { done: 1 });
  assert.equal((await post(`/api/profiles/${id}/quests`, { type: 'colour', target: 'cat', ok: true })).status, 400);
  assert.equal((await post(`/api/profiles/${id}/quests`, { type: 'x', target: 'cat', ok: true })).status, 400);

  const full = (await j(`/api/profiles/${id}`)).body;
  assert.equal(full.finds.cat.count, 2);
  assert.equal(full.finds.cat.stars.es, 2);
  assert.equal(full.quests.done, 1);
  assert.equal((await j('/api/profiles')).body.find((x) => x.id === id).foundCount, 1);

  // persisted atomically as JSON
  const disk = JSON.parse(await readFile(path.join(tmp, 'store', 'profiles.json'), 'utf8'));
  assert.ok(disk.profiles[id]);

  // delete removes photos
  assert.deepEqual((await j(`/api/profiles/${id}`, { method: 'DELETE' })).body, { ok: true });
  assert.equal((await j(`/api/profiles/${id}`)).status, 404);
  await assert.rejects(access(path.join(tmp, 'store', 'photos', id)));
  assert.equal((await fetch(base + f2.body.photo)).status, 404);
});

test('unknown profile and prototype-key ids', async () => {
  for (const id of ['nope', '__proto__', 'constructor']) {
    assert.equal((await j(`/api/profiles/${id}`)).status, 404, id);
    assert.equal((await post(`/api/profiles/${id}`, { name: 'x' }, 'PATCH')).status, 404, id);
    assert.equal((await j(`/api/profiles/${id}`, { method: 'DELETE' })).status, 404, id);
  }
});

test('oversized JSON body is rejected', async () => {
  const r = await j('/api/profiles', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'x', pad: 'y'.repeat(17000) }) });
  assert.equal(r.status, 413);
  assert.ok(r.body.error);
});

test('recognise: validation and a real inference', async () => {
  assert.equal((await postJpeg('/api/recognise', Buffer.from('definitely not a jpeg'))).status, 400);
  assert.equal((await postJpeg('/api/recognise', Buffer.alloc(3 * 1024 * 1024 + 10, 0xff))).status, 413);

  const manifestPath = path.join(HERE, 'photos', 'manifest.json');
  let photo = jpeg, expect = null;
  try {
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
    const fx = JSON.parse(await readFile(VOCAB, 'utf8')).words.map((w) => w.id);
    const m = manifest.find((e) => e.kind === 'word' && fx.includes(e.id));
    if (m) { photo = await readFile(path.join(HERE, 'photos', m.file)); expect = m.id; }
  } catch { /* no benchmark photos downloaded; fall back to a generated image */ }

  const r = await postJpeg('/api/recognise', photo);
  assert.equal(r.status, 200);
  assert.equal(r.body.guesses.length, 5);
  assert.equal(r.body.colours.length, 3);
  assert.equal(typeof r.body.confident, 'boolean');
  assert.equal(typeof r.body.ms, 'number');
  const scores = r.body.guesses.map((g) => g.score);
  assert.deepEqual([...scores].sort((a, b) => b - a), scores);
  assert.ok(scores.every((s) => s >= 0 && s <= 1));
  if (expect) assert.ok(r.body.guesses.some((g) => g.id === expect), `expected ${expect} in ${JSON.stringify(r.body.guesses)}`);
  else assert.equal(r.body.colours[0].id, 'red');
});

test('POST /api/diag appends one JSON line to diag.log, validates, and rotates at about 1 MB', async () => {
  const logFile = path.join(tmp, 'store', 'diag.log');
  const entry = { time: '2026-11-22T00:00:00.000Z', lang: 'zh', word: 'cow', path: 'recognised', stars: 3, events: [{ t: 1, type: 'start' }] };
  assert.equal((await post('/api/diag', entry)).status, 200);
  assert.equal((await post('/api/diag', { ...entry, stars: 1 })).status, 200);
  const lines = (await readFile(logFile, 'utf8')).trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(lines.length, 2);
  assert.deepEqual(lines[0].entry, entry);
  assert.equal(lines[1].entry.stars, 1);
  assert.ok(!Number.isNaN(Date.parse(lines[0].at)));

  assert.equal((await post('/api/diag', [1, 2])).status, 400);
  assert.equal((await j('/api/diag', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: 'nope' })).status, 400);
  assert.equal((await post('/api/diag', { pad: 'x'.repeat(17 * 1024) })).status, 413);
  assert.equal((await j('/api/diag')).status, 404);
  assert.equal((await readFile(logFile, 'utf8')).trim().split('\n').length, 2, 'rejected bodies are not logged');

  await writeFile(logFile, 'x'.repeat(1024 * 1024 + 5));
  assert.equal((await post('/api/diag', entry)).status, 200);
  assert.ok((await stat(`${logFile}.1`)).size > 1024 * 1024);
  const fresh = (await readFile(logFile, 'utf8')).trim().split('\n');
  assert.equal(fresh.length, 1);
  assert.equal(JSON.parse(fresh[0]).entry.word, 'cow');
});

// ---- speech grading (real Whisper model, `say`-generated clips; macOS only) ----
const grade = (lang, wordId, body, query = `lang=${lang}&wordId=${wordId}`) =>
  fetch(`${gbase}/api/grade?${query}`, { method: 'POST', headers: { 'Content-Type': 'audio/wav' }, body }).then(async (r) => ({ status: r.status, body: await r.json() }));
const vocabWord = async (id) => JSON.parse(await readFile(REAL_VOCAB, 'utf8')).words.find((w) => w.id === id);
const say = async (lang, wordId, voice = VOICES[lang][0]) => synthWav((await vocabWord(wordId)).t[lang].w, voice);

test('speech: 503 while the model loads, then health reports the grader', async () => {
  assert.equal(earlyStatus, 503);
  assert.ok(earlyBody.error);
  assert.equal((await j('/api/health')).body.grader.ready, false); // SPEECH=off server
  assert.equal(await gsrv.whenGraderReady(), true);
  const h = await (await fetch(`${gbase}/api/health`)).json();
  assert.equal(h.grader.ready, true);
  assert.equal(typeof h.grader.model, 'string');
  assert.equal(typeof h.ready, 'boolean'); // image recognition flag keeps its own meaning
  const off = await post('/api/grade?lang=zh&wordId=cat', {});
  assert.equal(off.status, 503);
});

test('speech: happy path in Mandarin, Cantonese and English, warm under 2.5 s', async () => {
  for (const [lang, id] of [['zh', 'cat'], ['yue', 'cat'], ['en', 'spoon']]) {
    const wav = await say(lang, id);
    await grade(lang, id, wav); // warm-up
    const r = await grade(lang, id, wav);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.stars, 3, `${lang}/${id}: ${JSON.stringify(r.body)}`);
    assert.ok(r.body.heard.length > 0);
    assert.ok(Array.isArray(r.body.alts));
    assert.equal(typeof r.body.ms, 'number');
    if (lang === 'en') { assert.equal(r.body.heardSounds, undefined); assert.equal(r.body.targetSounds, undefined); }
    else { assert.equal(typeof r.body.heardSounds, 'string'); assert.equal(typeof r.body.targetSounds, 'string'); }
    assert.ok(r.body.ms < 4000, `${lang} took ${r.body.ms} ms`); // 2.5 s on an idle Mac; slack for a busy CI box
  }
});

test('speech: another word earns at most 1 star, silence earns 0 and says so', async () => {
  const wrong = await grade('en', 'elephant', await say('en', 'spoon'));
  assert.equal(wrong.status, 200);
  assert.ok(wrong.body.stars <= 1, JSON.stringify(wrong.body));
  const wrongZh = await grade('zh', 'dog', await say('zh', 'apple'));
  assert.ok(wrongZh.body.stars <= 1, JSON.stringify(wrongZh.body)); // 苹果 against 狗
  const quiet = new Float32Array(32000);
  for (let i = 0; i < quiet.length; i++) quiet[i] = (Math.random() - 0.5) * 0.004;
  const s = await grade('zh', 'cat', wavFromFloat(quiet));
  assert.equal(s.status, 200);
  assert.equal(s.body.stars, 0);
  assert.equal(s.body.silent, true);
  assert.equal(s.body.heard, '');
  assert.equal(typeof s.body.ms, 'number');
});

test('speech: validation (bad lang, word, WAV, format, length, size)', async () => {
  const ok = await say('en', 'spoon');
  assert.equal((await grade('xx', 'spoon', ok)).status, 400);
  assert.equal((await grade('en', 'notaword', ok)).status, 400);
  assert.equal((await grade('en', 'spoon', ok, 'wordId=spoon')).status, 400);
  assert.equal((await grade('en', 'spoon', Buffer.from('this is not a wav file at all, just text'.repeat(3)))).status, 400);
  const stereo = Buffer.from(ok); stereo.writeUInt16LE(2, 22);
  assert.equal((await grade('en', 'spoon', stereo)).status, 400);
  const rate = Buffer.from(ok); rate.writeUInt32LE(44100, 24);
  assert.equal((await grade('en', 'spoon', rate)).status, 400);
  assert.equal((await grade('en', 'spoon', wavFromFloat(new Float32Array(2000)))).status, 400); // 0.125 s
  assert.equal((await grade('en', 'spoon', Buffer.alloc(1024 * 1024 + 100, 1))).status, 413);
  assert.equal((await fetch(`${gbase}/api/grade?lang=en&wordId=spoon`)).status, 404); // POST only
});
