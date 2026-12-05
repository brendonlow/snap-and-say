// Test-audio helpers: macOS `say` + `afconvert` -> 16 kHz mono PCM16 WAV, cached under test/speech/ (gitignored).
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdir, readFile, writeFile, rm, access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const run = promisify(execFile);
export const SPEECH_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'speech');

// Voices installed on the benchmark Mac (`say -v '?'`). First entry per language is the primary voice.
export const VOICES = {
  zh: ['Tingting', 'Eddy (Chinese (China mainland))'],
  yue: ['Sinji'],
  en: ['Karen', 'Daniel'], // Karen = en_AU, Daniel = en_GB
  es: ['Mónica', 'Paulina'],
  fr: ['Thomas', 'Amélie'],
  ja: ['Kyoko'],
  ko: ['Yuna'],
  it: ['Alice'],
};

export function wavFromFloat(samples) {
  const buf = Buffer.alloc(44 + samples.length * 2);
  buf.write('RIFF', 0); buf.writeUInt32LE(36 + samples.length * 2, 4); buf.write('WAVEfmt ', 8);
  buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20); buf.writeUInt16LE(1, 22); buf.writeUInt32LE(16000, 24);
  buf.writeUInt32LE(32000, 28); buf.writeUInt16LE(2, 32); buf.writeUInt16LE(16, 34); buf.write('data', 36);
  buf.writeUInt32LE(samples.length * 2, 40);
  for (let i = 0; i < samples.length; i++) buf.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(samples[i] * 32768))), 44 + i * 2);
  return buf;
}

export function floatFromWav(buf) { // our own writer / afconvert output; walks chunks
  let pos = 12;
  while (pos + 8 <= buf.length) {
    const id = buf.toString('latin1', pos, pos + 4), size = buf.readUInt32LE(pos + 4);
    if (id === 'data') {
      const n = Math.min(size, buf.length - pos - 8) >> 1, out = new Float32Array(n);
      for (let i = 0; i < n; i++) out[i] = buf.readInt16LE(pos + 8 + i * 2) / 32768;
      return out;
    }
    pos += 8 + size + (size & 1);
  }
  throw new Error('no data chunk');
}

// Synthesise `text` with `voice`; rate in words per minute (omit for the voice default). Returns a WAV buffer.
export async function synthWav(text, voice, { rate } = {}) {
  const key = createHash('sha1').update(JSON.stringify([text, voice, rate || 0])).digest('hex').slice(0, 16);
  const file = path.join(SPEECH_DIR, `${key}.wav`);
  try { await access(file); return await readFile(file); } catch { /* generate */ }
  await mkdir(SPEECH_DIR, { recursive: true });
  const aiff = path.join(tmpdir(), `snapsay-${process.pid}-${key}.aiff`);
  const wav = `${file}.${process.pid}.tmp`;
  try {
    await run('say', ['-v', voice, ...(rate ? ['-r', String(rate)] : []), '-o', aiff, '--', text]);
    await run('afconvert', ['-f', 'WAVE', '-d', 'LEI16@16000', '-c', '1', aiff, wav]);
    const buf = await readFile(wav);
    await writeFile(file, buf);
    return buf;
  } finally { await rm(aiff, { force: true }); await rm(wav, { force: true }); }
}

// 0.5 s of lead-in silence plus low white noise (about -46 dBFS rms) over the whole clip.
export function withLeadAndNoise(buf, seed = 1) {
  const x = floatFromWav(buf);
  const out = new Float32Array(8000 + x.length + 4000);
  out.set(x, 8000);
  let s = seed >>> 0 || 1;
  const rnd = () => { s ^= s << 13; s >>>= 0; s ^= s >>> 17; s ^= s << 5; s >>>= 0; return s / 4294967296; };
  for (let i = 0; i < out.length; i++) out[i] += (rnd() + rnd() + rnd() - 1.5) * 0.01;
  return wavFromFloat(out);
}
