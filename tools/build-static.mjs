// Builds the static, server-free copy of Snap & Say into dist/ (for GitHub Pages or any static host).
//
//   node tools/build-static.mjs
//
// dist/ = public/ minus everything dev-only or server-only (dev/, mock-api.js; score.js, the readings and listen.js ship because
// local mode grades speech on the phone, audio/<lang>/ holds the pre-generated voice clips), plus data/vocab.json, a config.js that selects the 'local' backend, the manifest/icon tags in index.html, a
// service worker with its precache list, .nojekyll and version.json (build time + content hash, shown under "About this device").
// It refuses to build when the on-device embeddings do not match data/vocab.json (fix: node tools/build-embeddings.mjs), when any
// file is 95 MB or more (GitHub's limit is 100 MB), or when anything that looks like personal data ends up in dist/.
import { createHash } from 'node:crypto';
import { cp, mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PUBLIC = path.join(ROOT, 'public');
const DIST = path.join(ROOT, 'dist');
const VOCAB = path.join(ROOT, 'data/vocab.json');
const MAX_FILE = 95 * 1024 * 1024;

const fail = (msg) => { console.error('\nBUILD FAILED: ' + msg + '\n'); process.exit(1); };
const rel = (p) => path.relative(DIST, p).split(path.sep).join('/');
const mb = (n) => (n / 1048576).toFixed(2) + ' MB';

// Left out of dist: only server mode (or development) needs them.
const SKIP_DIRS = new Set(['dev']);
const SKIP_FILES = new Set(['js/mock-api.js', 'config.js', '.DS_Store']);
const skip = (relPath) => SKIP_FILES.has(relPath) || relPath.split('/').some((s) => SKIP_DIRS.has(s) || s === '.DS_Store');

async function walk(dir) {
  const out = [];
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...await walk(p));
    else if (e.isFile()) out.push(p);
  }
  return out.sort();
}

// ---- 1. the on-device embeddings must describe exactly this vocab -------------------------------------------------------
const vocabRaw = await readFile(VOCAB, 'utf8');
const vocab = JSON.parse(vocabRaw);
const meta = JSON.parse(await readFile(path.join(PUBLIC, 'model/embeddings.json'), 'utf8'));
const same = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);
const problems = [];
if (!same(meta.words, vocab.words.map((w) => w.id))) problems.push('word ids/order differ between public/model/embeddings.json and data/vocab.json');
if (!same(meta.colours, vocab.colours.map((c) => c.id))) problems.push('colour ids/order differ between public/model/embeddings.json and data/vocab.json');
// Same fingerprint tools/build-embeddings.mjs stores: it also covers the image-model prompts, so a changed prompt is caught too.
const wordItems = vocab.words.map((w) => ({ id: w.id, phrases: w.prompts?.length ? w.prompts : [w.en] }));
const colourItems = vocab.colours.map((c) => ({ id: c.id, phrases: [c.en] }));
const hash = createHash('sha256').update(JSON.stringify({
  wordItems, colourItems, WORD_TEMPLATES: meta.templates?.word, COLOUR_TEMPLATES: meta.templates?.colour,
})).digest('hex').slice(0, 16);
if (hash !== meta.vocabHash) problems.push(`vocab fingerprint ${hash} does not match embeddings.json (${meta.vocabHash}): prompts or words changed since the embeddings were built`);
// embeddings.bin must be the very file embeddings.json describes (a same-size bin from another model scores garbage, silently).
const binSha = createHash('sha256').update(await readFile(path.join(PUBLIC, 'model', meta.bin.file))).digest('hex').slice(0, 32);
if (!meta.bin.sha256) problems.push('embeddings.json has no bin.sha256 (rebuild: node tools/build-embeddings.mjs)');
else if (binSha !== meta.bin.sha256) problems.push(`${meta.bin.file} (sha ${binSha}) is not the file embeddings.json describes (${meta.bin.sha256})`);
// The vision model must be the very file these embeddings were built for (the browser checks the same sha256 before it uses the model),
// and it must be the only model in public/model (a leftover older model would ship, and be downloaded by nobody).
try {
  const vbytes = await readFile(path.join(PUBLIC, 'model', meta.vision.file));
  if (vbytes.length !== meta.vision.bytes) problems.push(`${meta.vision.file} is ${vbytes.length} bytes, embeddings.json says ${meta.vision.bytes}`);
  if (!meta.vision.sha256) problems.push('embeddings.json has no vision.sha256 (rebuild: node tools/build-embeddings.mjs)');
  else if (createHash('sha256').update(vbytes).digest('hex') !== meta.vision.sha256) problems.push(`${meta.vision.file} is not the model file embeddings.json describes (vision.sha256 differs): the embeddings and the model are from different builds`);
} catch { problems.push(`${meta.vision.file} is missing from public/model`); }
for (const f of await readdir(path.join(PUBLIC, 'model'))) if (/\.onnx$/i.test(f) && f !== meta.vision.file) problems.push(`public/model/${f} is a model that embeddings.json does not use: delete it`);
for (const f of ['LICENSE-CLIP.txt', 'NOTICE.txt']) { try { await stat(path.join(PUBLIC, 'model', f)); } catch { problems.push(`public/model/${f} is missing (the model's licence must ship with it)`); } }
if (problems.length) fail(`the on-device embeddings are out of date with data/vocab.json:\n  - ${problems.join('\n  - ')}\n  Fix: node tools/build-embeddings.mjs   (then build again)`);
console.log(`embeddings match vocab: ${meta.words.length} words, ${meta.colours.length} colours, fingerprint ${hash}`);

// ---- 2. copy ------------------------------------------------------------------------------------------------------------
await rm(DIST, { recursive: true, force: true });
await mkdir(DIST, { recursive: true });
for (const src of await walk(PUBLIC)) {
  const r = path.relative(PUBLIC, src).split(path.sep).join('/');
  if (skip(r)) continue;
  await mkdir(path.dirname(path.join(DIST, r)), { recursive: true });
  await cp(src, path.join(DIST, r));
}
await mkdir(path.join(DIST, 'data'), { recursive: true });
await writeFile(path.join(DIST, 'data/vocab.json'), vocabRaw);
await writeFile(path.join(DIST, 'config.js'), "// Written by tools/build-static.mjs: this build has no server.\nwindow.SNAPSAY = { backend: 'local' };\n");
await writeFile(path.join(DIST, '.nojekyll'), '');

// index.html: manifest + real PNG touch icon (the data: SVG icon in public/ is for the server build).
let html = await readFile(path.join(DIST, 'index.html'), 'utf8');
const touch = /<link rel="apple-touch-icon"[^>]*>/;
if (!touch.test(html) || !html.includes('<script src="config.js"></script>')) fail('public/index.html no longer has the apple-touch-icon link or the config.js script the build rewrites');
html = html.replace(touch, '<link rel="apple-touch-icon" sizes="152x152" href="icons/icon-152.png">\n<link rel="apple-touch-icon" sizes="167x167" href="icons/icon-167.png">\n<link rel="apple-touch-icon" href="icons/icon-180.png">\n<link rel="manifest" href="manifest.webmanifest">');
await writeFile(path.join(DIST, 'index.html'), html);

// ---- 3. version + service worker ------------------------------------------------------------------------------------------
const content = createHash('sha256');
for (const f of await walk(DIST)) {
  const r = rel(f);
  if (r === 'sw.js') continue; // contains the version itself
  content.update(r + '\0').update(createHash('sha256').update(await readFile(f)).digest());
}
const version = content.digest('hex').slice(0, 12);
const heavy = (r) => /\.(onnx|wasm|bin)$/i.test(r) || r.startsWith('model/');
// audio/<lang>/ voice clips are not installed up front: only a profile in that language downloads them (sw.js warms them on demand).
const precache = ['./', ...(await walk(DIST)).map(rel).filter((r) => !heavy(r) && !r.startsWith('audio/') && !['sw.js', 'version.json', '.nojekyll'].includes(r))];
let sw = await readFile(path.join(DIST, 'sw.js'), 'utf8');
if (!sw.includes('__BUILD_VERSION__') || !sw.includes('/*__PRECACHE__*/')) fail('public/sw.js lost its placeholders');
sw = sw.replace('__BUILD_VERSION__', version).replace('/*__PRECACHE__*/', precache.map((p) => JSON.stringify(p)).join(', '));
await writeFile(path.join(DIST, 'sw.js'), sw);
const files0 = await walk(DIST);
await writeFile(path.join(DIST, 'version.json'), JSON.stringify({ app: 'snap-and-say', hash: version, builtAt: new Date().toISOString(), files: files0.length + 1 }, null, 1) + '\n');

// ---- 4. checks ----------------------------------------------------------------------------------------------------------------
const files = await walk(DIST);
const sizes = new Map();
for (const f of files) sizes.set(rel(f), (await stat(f)).size);

const big = [...sizes].filter(([, n]) => n >= MAX_FILE);
if (big.length) fail('files of 95 MB or more (GitHub Pages rejects 100 MB): ' + big.map(([r, n]) => `${r} ${mb(n)}`).join(', '));

// Personal data: nothing from the owner's store, photos, diagnostics or test material may ship.
const BAD_NAME = /(^|\/)(store|photos|speech|test|tests|node_modules|\.models|\.context)(\/|$)|diag\.log|profiles\.json|\.(jpe?g|heic|webp|wav|m4a|log|env)$|(^|\/)\.env/i;
// The pre-generated voice clips (tools/build-audio.mjs) are the one place audio files may ship: audio/<lang>/<16 hex>.m4a + index.json.
const VOICE_CLIP = /^audio\/[a-z]{2,3}\/([0-9a-f]{16}\.m4a|index\.json)$/;
const leaks = [...sizes.keys()].filter((r) => !VOICE_CLIP.test(r) && BAD_NAME.test(r));
// Every language's index must list exactly the clips that are in dist/ (a missing clip would fall back to the device voice, an orphan is dead weight).
let audioBytes = 0;
for (const r of [...sizes.keys()].filter((x) => /^audio\/[a-z]{2,3}\/index\.json$/.test(x))) {
  const dir = r.slice(0, r.lastIndexOf('/') + 1);
  const idx = JSON.parse(await readFile(path.join(DIST, r), 'utf8'));
  const listed = new Set(Object.values(idx.clips || {}));
  const present = [...sizes.keys()].filter((x) => x.startsWith(dir) && x.endsWith('.m4a')).map((x) => x.slice(dir.length));
  const lost = [...listed].filter((f) => !present.includes(f));
  const orphans = present.filter((f) => !listed.has(f));
  if (lost.length || orphans.length) leaks.push(`${r}: ${lost.length} listed clips are missing, ${orphans.length} clips are not listed (run node tools/build-audio.mjs)`);
  audioBytes += present.reduce((n, f) => n + sizes.get(dir + f), 0);
}
if (audioBytes > 15 * 1024 * 1024) fail(`voice clips total ${mb(audioBytes)}: over the 15 MB budget (tools/build-audio.mjs --max-mb)`);
const TEXT = /\.(js|mjs|json|html|css|webmanifest|md|txt)$/i;
const needles = [/\/Users\//, /brendon/i, /conductor\/workspaces/];
for (const [r, n] of sizes) {
  if (!TEXT.test(r) || n > 3 * 1024 * 1024) continue;
  const text = await readFile(path.join(DIST, r), 'utf8');
  for (const re of needles) if (re.test(text)) leaks.push(`${r} (mentions ${re})`);
}
if (leaks.length) fail('possible personal data in dist/:\n  - ' + leaks.join('\n  - '));

// Server-mode paths may only appear in api.js's server backend, which local mode never selects.
const rootAbs = [];
for (const [r, n] of sizes) {
  if (!/\.(js|mjs|html|css)$/i.test(r) || n > 3 * 1024 * 1024 || r.startsWith('vendor/')) continue;
  const text = await readFile(path.join(DIST, r), 'utf8');
  if (/['"`(]\/(api|photos)\b/.test(text) && r !== 'js/api.js') rootAbs.push(r);
}
if (rootAbs.length) fail('root-absolute /api or /photos paths outside the server backend in: ' + rootAbs.join(', '));
for (const bad of ['js/mock-api.js']) if (sizes.has(bad)) fail(bad + ' must not ship');
if (sizes.has('dev/ondevice-test.html')) fail('dev/ must not ship');

// ---- 5. report ----------------------------------------------------------------------------------------------------------------
let total = 0;
console.log('\nfile'.padEnd(52) + 'size');
for (const [r, n] of [...sizes].sort((a, b) => a[0].localeCompare(b[0]))) { total += n; console.log(r.padEnd(51) + ' ' + (n >= 1024 * 1024 ? mb(n) : (n / 1024).toFixed(1) + ' KB')); }
console.log(`\n${sizes.size} files, total ${mb(total)} (${total} bytes); largest: ` +
  [...sizes].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([r, n]) => `${r} ${mb(n)}`).join(', '));
console.log(`voice clips ${mb(audioBytes)}`);
console.log(`version ${version}; no file >= 95 MB; no personal data found; precached ${precache.length} shell files`);
console.log('BUILD OK -> ' + DIST);
