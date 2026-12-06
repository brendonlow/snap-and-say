// Draws the app icon (same artwork as the inline SVG icon in public/index.html) to real PNG files with headless Chrome:
//   node tools/make-icons.mjs        ->  public/icons/icon-152.png, icon-167.png, icon-180.png, icon-192.png, icon-512.png
// Full-bleed square, artwork inside the central 80% so it also works as a maskable icon. No dependencies.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, copyFileSync, mkdirSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(ROOT, 'public/icons');
const CHROME = process.env.CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
if (!existsSync(CHROME)) { console.error('Chrome not found at', CHROME, '(set CHROME=/path/to/chrome)'); process.exit(1); }

const svg = (px) => `<!doctype html><meta charset="utf-8"><style>html,body{margin:0;background:#FFF6E5}svg{display:block;width:${px}px;height:${px}px}</style>
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><rect width="100" height="100" fill="#FFF6E5"/>
<g transform="translate(50 50) scale(.98) translate(-50 -50)">
<rect x="14" y="28" width="72" height="54" rx="14" fill="#FF6B4A" stroke="#1F2A44" stroke-width="5"/>
<rect x="34" y="18" width="32" height="16" rx="6" fill="#FFC83D" stroke="#1F2A44" stroke-width="5"/>
<circle cx="50" cy="55" r="18" fill="#fff" stroke="#1F2A44" stroke-width="5"/><circle cx="50" cy="55" r="8" fill="#17B8A6"/></g></svg>`;

mkdirSync(OUT, { recursive: true });
const tmp = mkdtempSync(path.join(tmpdir(), 'snapsay-icons-'));
try {
  for (const px of [152, 167, 180, 192, 512]) {
    const html = path.join(tmp, `i${px}.html`);
    const png = path.join(tmp, `i${px}.png`);
    writeFileSync(html, svg(px));
    const r = spawnSync(CHROME, ['--headless=new', '--disable-gpu', '--hide-scrollbars', '--force-device-scale-factor=1',
      `--window-size=${px},${px}`, `--user-data-dir=${path.join(tmp, 'p' + px)}`, `--screenshot=${png}`, `file://${html}`], { stdio: 'ignore', timeout: 60000 });
    if (!existsSync(png)) { console.error('screenshot failed for', px, r.status); process.exit(1); }
    const dest = path.join(OUT, `icon-${px}.png`);
    copyFileSync(png, dest);
    const fin = readFileSync(dest);
    if (fin.readUInt32BE(16) !== px || fin.readUInt32BE(20) !== px) { console.error(`wrong size for ${dest}`); process.exit(1); }
    console.log(`icon-${px}.png ${fin.readUInt32BE(16)}x${fin.readUInt32BE(20)} ${fin.length} bytes`);
  }
} finally { rmSync(tmp, { recursive: true, force: true }); }
