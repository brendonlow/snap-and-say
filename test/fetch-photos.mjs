// Downloads candidate benchmark photos from Wikimedia Commons into test/photos/ and writes test/photos/manifest.json.
// Usage: node test/fetch-photos.mjs [--vocab data/vocab.json] [--words 80] [--skip 0] [--per 2] [--colour-set 1|2] [--only words|colours] [--out candidates.json]
// Candidates must then be reviewed by eye (see test/contact-sheet.mjs); mislabelled ones are removed from the manifest.
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const arg = (n, d) => { const i = process.argv.indexOf(`--${n}`); return i > 0 ? process.argv[i + 1] : d; };
const vocab = JSON.parse(await readFile(path.resolve(ROOT, arg('vocab', 'data/vocab.json')), 'utf8'));
const WORDS = Number(arg('words', 80));
const PER = Number(arg('per', 2));
const SKIP = Number(arg('skip', 0));
const CSET = Number(arg('colour-set', 1));
const ONLY = arg('only', 'all');
const OUTNAME = arg('out', 'candidates.json');
const UA = 'snap-and-say-bench/0.1';
const OUT = path.join(ROOT, 'test', 'photos');
const BAD_TITLE = /(drawing|painting|illustration|diagram|logo|icon|map|sketch|poster|cartoon|clipart|vector|engraving|stamp|coat of arms|flag|\bsvg\b|screenshot|lithograph|print|antique|museum)/i;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function api(params) {
  const url = 'https://commons.wikimedia.org/w/api.php?' + new URLSearchParams({ format: 'json', ...params });
  for (let i = 0; i < 4; i++) {
    const r = await fetch(url, { headers: { 'User-Agent': UA } });
    if (r.status === 429) { await sleep(3000 * (i + 1)); continue; }
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    return r.json();
  }
  throw new Error('rate limited');
}

async function search(q, n) {
  const j = await api({
    action: 'query', generator: 'search', gsrnamespace: '6', gsrsearch: `filetype:bitmap ${q}`, gsrlimit: '25',
    prop: 'imageinfo', iiprop: 'url|mime|size', iiurlwidth: '640',
  });
  const pages = Object.values(j.query?.pages || {}).sort((a, b) => a.index - b.index);
  const out = [];
  for (const p of pages) {
    const ii = p.imageinfo?.[0];
    if (!ii || ii.mime !== 'image/jpeg' || ii.width < 400 || ii.height < 300 || BAD_TITLE.test(p.title)) continue;
    out.push({ title: p.title, thumb: ii.thumburl, page: ii.descriptionurl });
    if (out.length >= n) break;
  }
  return out;
}

async function download(url, file) {
  for (let i = 0; i < 4; i++) {
    const r = await fetch(url, { headers: { 'User-Agent': UA } });
    if (r.status === 429) { await sleep(3000 * (i + 1)); continue; }
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const buf = Buffer.from(await r.arrayBuffer());
    if (!(buf[0] === 0xff && buf[1] === 0xd8)) throw new Error('not a JPEG');
    await writeFile(file, buf);
    return;
  }
  throw new Error('rate limited');
}

// Pick words round-robin across categories so every category is covered.
const byCat = new Map();
for (const w of vocab.words) { if (!byCat.has(w.category)) byCat.set(w.category, []); byCat.get(w.category).push(w); }
const picked = [];
for (let i = 0; picked.length < WORDS + SKIP; i++) {
  let any = false;
  for (const list of byCat.values()) if (list[i]) { any = true; if (picked.length < WORDS + SKIP) picked.push(list[i]); }
  if (!any) break;
}
// Colour photos: an ordinary object that is clearly one colour.
const COLOUR_QUERIES = {
  1: { red: 'red apple', blue: 'blue door', green: 'green leaf', yellow: 'yellow banana', orange: 'orange fruit', purple: 'purple flower',
    pink: 'pink flower', white: 'white cat', black: 'black cat', brown: 'brown cow', grey: 'grey elephant' },
  2: { red: 'red fire engine', blue: 'blue bucket', yellow: 'yellow lemon', purple: 'purple eggplant', white: 'white swan',
    black: 'black piano', brown: 'brown bear', grey: 'grey elephant', pink: 'pink balloon', orange: 'orange traffic cone' },
}[CSET];

await mkdir(OUT, { recursive: true });
const manifest = [];
for (const w of ONLY === 'colours' ? [] : picked.slice(SKIP)) {
  try {
    const hits = await search(`${w.prompts?.[0] || w.en} photograph`, PER);
    let n = 0;
    for (const h of hits) {
      const file = `${w.id}__${++n}.jpg`;
      try { await download(h.thumb, path.join(OUT, file)); } catch (e) { console.error(`  ${file}: ${e.message}`); continue; }
      manifest.push({ file, kind: 'word', id: w.id, source: h.page, title: h.title });
      await sleep(400);
    }
    console.log(`${w.id}: ${n}`);
  } catch (e) { console.error(`${w.id}: ${e.message}`); }
  await sleep(400);
}
for (const c of ONLY === 'words' ? [] : vocab.colours) {
  const q = COLOUR_QUERIES[c.id];
  if (!q) continue;
  try {
    const hits = await search(`${q} photograph`, 2);
    let n = 0;
    for (const h of hits) {
      const file = `colour-${c.id}__${CSET === 1 ? '' : 's' + CSET + '_'}${++n}.jpg`;
      try { await download(h.thumb, path.join(OUT, file)); } catch (e) { console.error(`  ${file}: ${e.message}`); continue; }
      manifest.push({ file, kind: 'colour', id: c.id, source: h.page, title: h.title });
      await sleep(400);
    }
    console.log(`colour ${c.id}: ${n}`);
  } catch (e) { console.error(`colour ${c.id}: ${e.message}`); }
}
await writeFile(path.join(OUT, OUTNAME), JSON.stringify(manifest, null, 1));
console.log(`${manifest.length} candidates written to test/photos/${OUTNAME} (review, then save as manifest.json)`);
