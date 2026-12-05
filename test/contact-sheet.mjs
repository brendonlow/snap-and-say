// Builds numbered contact sheets of candidate photos for visual review: node test/contact-sheet.mjs [per-sheet]
// Usage: node test/contact-sheet.mjs [per-sheet] [candidates-file] [sheet-prefix]
// Output: test/photos/<prefix>-<n>.jpg
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';

const DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'photos');
const list = JSON.parse(await readFile(path.join(DIR, process.argv[3] || 'candidates.json'), 'utf8'));
const per = Number(process.argv[2]) || 30, cols = 6, W = 240, H = 200, LAB = 22;
for (let s = 0; s * per < list.length; s++) {
  const chunk = list.slice(s * per, (s + 1) * per);
  const rows = Math.ceil(chunk.length / cols);
  const comps = [];
  for (let i = 0; i < chunk.length; i++) {
    const x = (i % cols) * W, y = Math.floor(i / cols) * (H + LAB);
    const img = await sharp(path.join(DIR, chunk[i].file)).rotate().resize(W - 4, H - 4, { fit: 'contain', background: '#222' }).jpeg().toBuffer();
    comps.push({ input: img, left: x + 2, top: y + 2 });
    const label = `${chunk[i].file.replace('.jpg', '')}`.replace(/&/g, '&amp;');
    comps.push({ input: Buffer.from(`<svg width="${W}" height="${LAB}"><text x="4" y="16" font-size="14" font-family="Helvetica" fill="#fff">${label}</text></svg>`), left: x, top: y + H });
  }
  const out = await sharp({ create: { width: cols * W, height: rows * (H + LAB), channels: 3, background: '#000' } }).composite(comps).jpeg({ quality: 80 }).toBuffer();
  await writeFile(path.join(DIR, `${process.argv[4] || 'sheet'}-${s + 1}.jpg`), out);
}
console.log('sheets written');
