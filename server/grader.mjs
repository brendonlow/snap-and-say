// Spoken-word grader: a locally run Whisper model (transformers.js, onnxruntime-node) transcribes a short WAV clip and
// public/js/score.js turns the transcript(s) into 1-3 stars. Nothing leaves this Mac; audio is never written to disk.
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { env, pipeline } from '@huggingface/transformers';
import { scoreSpeech, setReadings, hasReadings, soundSeq, targetSeqs, showSeq } from '../public/js/score.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
env.cacheDir = path.join(ROOT, '.models'); // same cache as the image recogniser (same value; nothing else shared)
env.allowLocalModels = false;

// ---------------------------------------------------------------------------
// TUNING CONSTANTS - the default model/dtype was chosen by test/speech-bench.mjs (results in README.md).
// ---------------------------------------------------------------------------
export const DEFAULT_GRADER_MODEL = 'onnx-community/whisper-medium-ONNX';
export const DEFAULT_GRADER_DTYPE = { encoder_model: 'fp32', decoder_model_merged: 'q4f16' };
export const MAX_WAV_BYTES = 1024 * 1024;
export const MIN_SECONDS = 0.25;
const SAMPLE_RATE = 16000;
const MAX_NEW_TOKENS = 32; // single words; also bounds a repetition loop
// ---------------------------------------------------------------------------

export class GraderError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

// vocab language id -> Whisper language code. yue uses the Cantonese token when the model has one, else Chinese.
const WHISPER_LANG = { zh: 'zh', yue: 'yue', en: 'en', es: 'es', fr: 'fr', ja: 'ja', ko: 'ko', it: 'it', vi: 'vi', ne: 'ne' };

// ---- WAV ----
// 16 kHz mono 16-bit PCM only. Chunks are walked (afconvert and browsers add LIST/FLLR chunks before `data`).
export function parseWav(buf) {
  if (buf.length < 44 || buf.toString('latin1', 0, 4) !== 'RIFF' || buf.toString('latin1', 8, 12) !== 'WAVE') {
    throw new GraderError(400, 'Body must be a WAV file');
  }
  let fmt = null, data = null;
  let pos = 12;
  while (pos + 8 <= buf.length) {
    const id = buf.toString('latin1', pos, pos + 4);
    let size = buf.readUInt32LE(pos + 4);
    const start = pos + 8;
    if (id === 'data') {
      if (size === 0xffffffff || start + size > buf.length) size = buf.length - start; // streamed / truncated header
      data = buf.subarray(start, start + size);
      break;
    }
    if (id === 'fmt ' && size >= 16 && start + 16 <= buf.length) {
      fmt = { tag: buf.readUInt16LE(start), ch: buf.readUInt16LE(start + 2), rate: buf.readUInt32LE(start + 4), bits: buf.readUInt16LE(start + 14) };
    }
    pos = start + size + (size & 1);
  }
  if (!fmt || !data) throw new GraderError(400, 'Body must be a WAV file');
  if (fmt.tag !== 1 || fmt.ch !== 1 || fmt.rate !== SAMPLE_RATE || fmt.bits !== 16) {
    throw new GraderError(400, 'WAV must be 16 kHz mono 16-bit PCM');
  }
  const n = data.length >> 1;
  const samples = new Float32Array(n);
  for (let i = 0; i < n; i++) samples[i] = data.readInt16LE(i * 2) / 32768;
  if (n / SAMPLE_RATE < MIN_SECONDS) throw new GraderError(400, 'Recording is too short');
  return samples;
}

// ---- silence ----
const FRAME = 320; // 20 ms
function frameRms(samples) {
  const n = Math.floor(samples.length / FRAME);
  const out = new Float32Array(n);
  for (let f = 0; f < n; f++) {
    let s = 0;
    for (let i = f * FRAME, e = i + FRAME; i < e; i++) s += samples[i] * samples[i];
    out[f] = Math.sqrt(s / FRAME);
  }
  return out;
}

// Returns { silent, samples } where samples has leading/trailing silence removed (150 ms kept each side) and 0.5 s of zeros added.
// A clip is silent when nothing rises clearly above its own noise floor, or it is quieter than about -42 dBFS.
export function trimAndCheck(samples) {
  const rms = frameRms(samples);
  if (rms.length < 3) return { silent: true, samples };
  const sorted = Float32Array.from(rms).sort();
  const floor = sorted[Math.floor(sorted.length * 0.1)];
  const peak = sorted[sorted.length - 1];
  if (peak < 0.008 || (peak < 0.05 && peak < 4 * floor)) return { silent: true, samples };
  const thr = Math.max(0.006, floor * 3, peak * 0.06);
  let first = 0, last = rms.length - 1;
  while (first < last && rms[first] < thr) first++;
  while (last > first && rms[last] < thr) last--;
  const pad = 0.15 * SAMPLE_RATE;
  const a = Math.max(0, first * FRAME - pad), b = Math.min(samples.length, (last + 1) * FRAME + pad);
  // 0.5 s of zeros each side: measurably better on isolated words than a tight crop (Whisper expects some lead-in).
  const lead = 0.5 * SAMPLE_RATE;
  const body = samples.subarray(a, b);
  const out = new Float32Array(body.length + 2 * lead);
  out.set(body, lead);
  return { silent: false, samples: out };
}

// ---- hallucinations ----
// Whisper invents boilerplate for quiet/noisy clips. Anything matching is treated as "nothing heard".
// Whisper's training data is full of subtitle credits and sign-offs, and it produces them for quiet or very short clips.
// STRONG markers condemn a transcript wherever they appear; WEAK ones only when they are most of what was heard.
const STRONG = [
  /subtitles? (by|from)|translated by|amara\.org|transcribed by|captions? by|www\.|\.com\b/,
  /字幕|詞曲|词曲|作詞|作词|作曲|李宗盛|明镜|明鏡|點贊|点赞|訂閱|订阅|收看|收睇|收听|收聽|觀看|观看/,
  /subt[ií]tulos|suscr[ií]bete|sous-titr|abonnez|sottotitoli|iscriviti/,
  /チャンネル登録|ご視聴|ご覧いただき|字幕/,
  /구독과 좋아요|시청해 주셔서|자막/,
  /subscribe|like and/,
];
const WEAK = [
  /thank(s| you)( so much)?( very much)?( for (watching|listening|your attention))?/,
  /see you (in the )?next (time|video)|bye bye|goodbye/,
  /^(you|uh|um|hmm+|mm+|ah+|oh+|\.+)$/,
  /gracias( por (ver|mirar|vernos))?/,
  /merci( d'avoir regard[eé]| beaucoup)?/,
  /grazie( per la visione| a tutti)?/,
  /ありがとうございました|ありがとう/,
  /감사합니다/,
  /(多謝|多谢|謝謝|谢谢|唔該|唔该|感謝|感谢)(您|你|大家|晒|哂)?/,
];
export function isHallucination(text) {
  const t = text.toLowerCase().replace(/[\s.,!?。，！？、…~♪♬-]+/g, ' ').trim();
  if (!t) return true;
  if (/^[\p{P}\p{S}\s]+$/u.test(t)) return true;
  if (STRONG.some((re) => re.test(t))) return true;
  for (const re of WEAK) {
    const m = re.exec(t);
    if (m && m[0].length >= t.length * 0.6) return true; // the boilerplate is most of what was heard
  }
  // degenerate repetition: one short unit repeated 4+ times
  return /^(.{1,6}?)\1{3,}$/u.test(t.replace(/\s+/g, ''));
}

// ---- model ----
export async function createGrader({ model = DEFAULT_GRADER_MODEL, dtype = DEFAULT_GRADER_DTYPE, cacheDir, yueToken = process.env.GRADER_YUE_TOKEN === 'on' } = {}) {
  if (cacheDir) env.cacheDir = cacheDir;
  const t0 = performance.now();
  const asr = await pipeline('automatic-speech-recognition', model, { dtype });
  const gen = asr.model.generation_config;
  const langToId = gen.lang_to_id || {};
  const startId = gen.decoder_start_token_id;
  const transcribeId = gen.task_to_id?.transcribe;
  const noTsId = gen.no_timestamps_token_id;
  const hasYue = yueToken && '<|yue|>' in langToId;

  // Forced Chinese output. Whisper answers short isolated Chinese words with romanisation ("Wulay", "Sanyang") or digits
  // about as often as with characters, and romanisation cannot be compared by sound. So for zh/yue every text token that
  // has a letter or digit but no Han character is banned (byte-fragment tokens stay allowed: Han characters are built from
  // them). Computed once, on first use, and added to the model's own suppress list.
  let chineseBan = null;
  function banForChinese() {
    if (chineseBan) return chineseBan;
    const ban = new Set(gen.suppress_tokens || []);
    const limit = Math.min(gen.eos_token_id ?? 50257, 60000);
    for (let id = 0; id < limit; id++) {
      const text = asr.tokenizer.decode([id], { skip_special_tokens: false });
      if (/[\p{L}\p{N}]/u.test(text) && !/\p{Script=Han}/u.test(text)) ban.add(id);
    }
    return (chineseBan = [...ban]);
  }

  function prefixFor(langId) {
    let code = WHISPER_LANG[langId];
    if (code === 'yue' && !hasYue) code = 'zh';
    const id = langToId[`<|${code}|>`];
    if (id == null) throw new GraderError(400, `Speech grading does not support ${langId}`);
    return [startId, id, transcribeId, noTsId];
  }

  // One inference at a time; this chain is private to the grader.
  let chain = Promise.resolve();
  const serial = (fn) => { const run = chain.then(fn, fn); chain = run.catch(() => {}); return run; };

  // samples: Float32Array 16 kHz (already trimmed). Greedy decode: transformers.js 4.3.2 has no real beam search (its
  // "beam" sampler just takes the top token) and returns one sequence, so `texts` has one entry.
  function transcribe(samples, langId) {
    const prefix = prefixFor(langId);
    return serial(async () => {
      const t = performance.now();
      const { input_features } = await asr.processor(samples); // pads (or crops) to Whisper's 30 s window
      const out = await asr.model.generate({
        inputs: input_features, decoder_input_ids: prefix, max_new_tokens: MAX_NEW_TOKENS,
        num_beams: 1, do_sample: false,
        ...(langId === 'zh' || langId === 'yue' ? { suppress_tokens: banForChinese() } : {}),
      });
      const texts = asr.tokenizer.batch_decode(out, { skip_special_tokens: true }).map((s) => s.trim());
      return { texts, ms: performance.now() - t };
    });
  }

  banForChinese();
  return { model, dtype, hasYue, loadMs: performance.now() - t0, transcribe };
}

// ---- grading (pure given a transcribe result) ----
export async function loadReadings(publicDir = path.join(ROOT, 'public')) {
  for (const l of ['zh', 'yue']) {
    if (!hasReadings(l)) setReadings(l, JSON.parse(await readFile(path.join(publicDir, 'data', `readings-${l}.json`), 'utf8')));
  }
}

// score.js says "close" (2) when any window of a long text is near the target; a long sentence that merely contains
// some similar sound is a hallucination, not a near miss. An exact hit inside the text (3) is kept: "it's a spoon" is fine.
function cappedScore(heard, t, langId) {
  const s = scoreSpeech([heard], t, langId);
  if (s !== 2) return s;
  const sound = langId === 'zh' || langId === 'yue';
  const units = (x) => (sound ? soundSeq(x, langId).length : [...x].length);
  const target = sound ? (targetSeqs(t, langId)[0]?.length || 1) : [...String(t.w || '')].length;
  return units(heard) > 2 * target + 3 ? 1 : 2;
}

// Turns hypotheses into the API response (without `ms`). `t` is vocab word.t[langId].
export function gradeTexts(texts, t, langId) {
  const seen = new Set();
  const hyps = [];
  for (const x of texts) {
    const s = String(x || '').trim();
    if (s && !seen.has(s) && !isHallucination(s)) { seen.add(s); hyps.push(s); }
  }
  if (!hyps.length) return { stars: 0, heard: '', silent: true };
  let stars = 0, heard = hyps[0];
  for (const h of hyps) {
    const s = cappedScore(h, t, langId);
    if (s > stars) { stars = s; heard = h; }
  }
  const out = { stars, heard, alts: hyps.filter((h) => h !== heard) };
  if (langId === 'zh' || langId === 'yue') {
    out.heardSounds = showSeq(soundSeq(heard, langId));
    const seqs = targetSeqs(t, langId);
    if (seqs.length) out.targetSounds = showSeq(seqs[0]);
  }
  return out;
}

// Full path used by the server: WAV bytes -> response.
export async function gradeWav(grader, buf, t, langId) {
  const t0 = performance.now();
  const samples = parseWav(buf);
  const { silent, samples: trimmed } = trimAndCheck(samples);
  if (silent) return { stars: 0, heard: '', silent: true, ms: Math.round(performance.now() - t0) };
  const { texts } = await grader.transcribe(trimmed, langId);
  if (process.env.GRADER_DEBUG) console.log(`[snap-and-say] grader ${langId}: ${JSON.stringify(texts)}`);
  const out = gradeTexts(texts, t, langId);
  return { ...out, ms: Math.round(performance.now() - t0) };
}
