// The game's own recorder: raw microphone PCM through Web Audio (AudioWorklet, ScriptProcessor on older Safari),
// simple energy-based endpointing, resampled to 16 kHz mono PCM16 WAV, and playback through the shared AudioContext.
// No recorder API, no audio element, nothing is stored or logged except levels.
import { audioContext } from './speech.js';

export const TARGET_RATE = 16000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Test hooks, only active with ?sayTest=1: window.__sayTest collects uploads, plays and timings.
export const testHooks = () => (new URLSearchParams(location.search).get('sayTest') === '1' ? (window.__sayTest ??= { uploads: [], plays: [], times: {} }) : null);

export const recorderSupported = () => !!(navigator.mediaDevices?.getUserMedia && (window.AudioContext || window.webkitAudioContext));

// Box-average resample (good enough for speech going to a speech model).
export function resample(x, from, to = TARGET_RATE) {
  if (from === to) return Float32Array.from(x);
  const ratio = from / to;
  const n = Math.floor(x.length / ratio);
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const a = i * ratio;
    const b = Math.min(x.length, a + ratio);
    let sum = 0;
    let w = 0;
    for (let j = Math.floor(a); j < Math.ceil(b); j++) {
      const wt = Math.min(j + 1, b) - Math.max(j, a);
      if (wt > 0) { sum += x[j] * wt; w += wt; }
    }
    out[i] = w ? sum / w : 0;
  }
  return out;
}

export function levels(x) {
  let peak = 0;
  let sq = 0;
  for (let i = 0; i < x.length; i++) { const v = Math.abs(x[i]); if (v > peak) peak = v; sq += x[i] * x[i]; }
  return { peak, rms: x.length ? Math.sqrt(sq / x.length) : 0 };
}

// 16-bit PCM mono WAV.
export function encodeWav(x, rate = TARGET_RATE) {
  const buf = new ArrayBuffer(44 + x.length * 2);
  const v = new DataView(buf);
  const str = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
  str(0, 'RIFF'); v.setUint32(4, 36 + x.length * 2, true); str(8, 'WAVE'); str(12, 'fmt ');
  v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, rate, true); v.setUint32(28, rate * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
  str(36, 'data'); v.setUint32(40, x.length * 2, true);
  for (let i = 0; i < x.length; i++) v.setInt16(44 + i * 2, Math.max(-1, Math.min(1, x[i])) * 0x7fff, true);
  return new Blob([buf], { type: 'audio/wav' });
}

// ---- iOS audio session + the shared playback element ----
// Web Audio is muted by the ring/silent switch on iPhone, media elements are not; and an element only plays without a
// gesture if that same element was started inside one. So ONE element is created and primed in the mic tap.
const setSession = (type) => { try { if (navigator.audioSession) navigator.audioSession.type = type; } catch { /* ignore */ } };
const sessionType = () => { try { return navigator.audioSession ? String(navigator.audioSession.type) : 'n/a'; } catch { return 'n/a'; } };

let playEl = null;
let silentUrl = null;
function sharedElement() {
  if (!playEl) {
    playEl = new Audio();
    playEl.setAttribute('playsinline', '');
    playEl.preload = 'auto';
  }
  return playEl;
}
// Call synchronously inside the tap (record() does): start the shared element on a tiny silent clip, then pause it.
function primePlayback() {
  try {
    const el = sharedElement();
    silentUrl ||= URL.createObjectURL(encodeWav(new Float32Array(800), 8000));
    el.src = silentUrl;
    el.volume = 1;
    el.muted = false;
    const p = el.play();
    if (p && p.then) p.then(() => { try { el.pause(); } catch { /* ignore */ } }).catch(() => {});
  } catch { /* ignore */ }
}

// Test only (?failPlay=element|both): make playback fail the way a locked-down Safari might.
(() => {
  const mode = new URLSearchParams(location.search).get('failPlay');
  if (!mode || !testHooks()) return;
  HTMLMediaElement.prototype.play = () => Promise.reject(new DOMException('stubbed for the test', 'NotAllowedError'));
  if (mode === 'both') BaseAudioContext.prototype.createBuffer = () => { throw new DOMException('stubbed for the test', 'NotSupportedError'); };
})();

let current = null;
const releaseOnHide = () => { if (document.hidden && current) current.stop('hidden'); };
document.addEventListener('visibilitychange', releaseOnHide);
addEventListener('pagehide', () => current?.cancel());

let workletLoad = null;
function loadWorklet(ctx) {
  if (!ctx.audioWorklet || typeof AudioWorkletNode === 'undefined') return Promise.reject(new Error('no worklet'));
  workletLoad ||= ctx.audioWorklet.addModule(new URL('./recorder-worklet.js', import.meta.url)).catch((e) => { workletLoad = null; throw e; });
  return workletLoad;
}

// Start recording. MUST be called synchronously inside the tap/click handler: the AudioContext is resumed and
// getUserMedia is requested right here, before any await. Returns { done, stop(), cancel() }.
// done resolves (never rejects) to either { error: 'denied'|'no-mic'|'unsupported'|'cancelled'|'error', name }
// or { reason: 'speech-end'|'max'|'none'|'stopped'|'hidden', heardSpeech, samples (16 kHz, trimmed), wav, ms,
//      peak, rms, sampleRate, worklet }.
// hold: true = do not endpoint by itself (energy-based end of speech / no speech) until ctrl.release() is called; only maxMs or
// stop() end it. Used while the speech recogniser is running, so the microphone is never cut under it.
export function record({ onLevel, maxMs = 5000, noSpeechMs = 4000, endMs = 700, startDelayMs = 150, hold = false } = {}) {
  const t0 = performance.now();
  let finish;
  const done = new Promise((res) => { finish = res; });
  let stopReason = null;
  let cancelled = false;
  let end = () => {}; // set once capturing
  const ctrl = {
    done,
    stop: (why = 'stopped') => { stopReason ||= why; end(why); },
    cancel: () => { cancelled = true; end('cancelled'); },
    release: () => { holding = false; },
  };
  let holding = hold;
  let ctx = null;
  try { ctx = audioContext(); } catch { ctx = null; }
  if (!ctx || !navigator.mediaDevices?.getUserMedia) { finish({ error: 'unsupported' }); return ctrl; }
  if (current) current.cancel();
  current = ctrl;

  setSession('play-and-record');
  primePlayback();
  const wl = loadWorklet(ctx); // start loading the worklet in parallel with the permission prompt
  wl.catch(() => {});
  const want = { audio: { echoCancellation: true, noiseSuppression: true, channelCount: 1 } };
  const gum = navigator.mediaDevices.getUserMedia(want).catch((e) => {
    if (e && e.name === 'OverconstrainedError') return navigator.mediaDevices.getUserMedia({ audio: true });
    throw e;
  });

  gum.then(async (stream) => {
    // What the phone did to the capture (a second capture can mute this one): reported by the speech check.
    const gumMs = Math.round(performance.now() - t0);
    const mutedEver = [];
    stream.getAudioTracks().forEach((tr, i) => { mutedEver[i] = tr.muted; tr.addEventListener('mute', () => { mutedEver[i] = true; }); });
    const trackInfo = () => stream.getAudioTracks().map((tr, i) => ({ muted: tr.muted, mutedEver: !!mutedEver[i], state: tr.readyState }));
    const release = () => { try { stream.getTracks().forEach((t) => t.stop()); } catch { /* ignore */ } };
    try {
      await ctx.resume().catch(() => {});
      const wait = startDelayMs - (performance.now() - t0); // let any cancelled speech output finish dying first
      if (wait > 0) await sleep(wait);
      if (cancelled) { release(); return finish({ error: 'cancelled' }); }
      if (stopReason) { release(); return finish(empty('none')); }

      const rate = ctx.sampleRate;
      const src = ctx.createMediaStreamSource(stream);
      const sink = ctx.createGain();
      sink.gain.value = 0; // never play the mic back live
      sink.connect(ctx.destination);
      let node;
      let worklet = false;
      const chunks = [];
      let total = 0;
      let floor = 0.006;
      let calibrated = 0;
      let calibMin = Infinity;
      let startIdx = -1;
      let loudRun = 0;
      let lastLoudEnd = 0;
      let over = false;
      let finished = false;
      const onChunk = (c) => {
        if (finished) return;
        chunks.push(c);
        let sq = 0;
        for (let i = 0; i < c.length; i++) sq += c[i] * c[i];
        const rms = Math.sqrt(sq / c.length);
        try { onLevel?.(rms); } catch { /* ignore */ }
        const dur = c.length / rate;
        const before = total;
        total += c.length;
        const elapsed = total / rate;
        // adaptive noise floor: the quietest block of the first 250 ms (capped, in case the child starts at once), then slow tracking
        if (calibrated < 0.25) { calibrated += dur; calibMin = Math.min(calibMin, rms); floor = Math.min(0.012, Math.max(0.003, calibMin)); } else if (startIdx < 0 && rms < floor * 2) floor = 0.95 * floor + 0.05 * rms;
        const thr = Math.max(0.012, 3 * Math.min(floor, 0.012));
        const loud = rms > (startIdx >= 0 ? thr * 0.7 : thr);
        if (loud) {
          loudRun += dur;
          if (startIdx < 0 && loudRun >= 0.06) startIdx = Math.max(0, before - Math.round((loudRun - dur) * rate));
          lastLoudEnd = total;
        } else loudRun = 0;
        if (!holding && startIdx >= 0 && (total - lastLoudEnd) / rate >= endMs / 1000) over = 'speech-end';
        else if (elapsed * 1000 >= maxMs) over = 'max';
        else if (!holding && startIdx < 0 && elapsed * 1000 >= noSpeechMs) over = 'none';
        if (over) finishNow(over);
      };
      try {
        await wl;
        node = new AudioWorkletNode(ctx, 'snapsay-tap', { numberOfInputs: 1, numberOfOutputs: 1, channelCount: 1 });
        node.port.onmessage = (e) => onChunk(e.data);
        worklet = true;
      } catch {
        node = ctx.createScriptProcessor(4096, 1, 1);
        node.onaudioprocess = (e) => onChunk(new Float32Array(e.inputBuffer.getChannelData(0)));
      }
      src.connect(node);
      node.connect(sink);

      function finishNow(why) {
        if (finished) return;
        finished = true;
        try { node.disconnect(); src.disconnect(); sink.disconnect(); } catch { /* ignore */ }
        if (node.port) node.port.onmessage = null;
        if (node.onaudioprocess) node.onaudioprocess = null;
        const tracks = trackInfo();
        release(); // mic off before anything plays (iOS plays quietly through the earpiece otherwise)
        setSession('playback');
        if (current === ctrl) current = null;
        if (why === 'cancelled') return finish({ error: 'cancelled' });
        const all = new Float32Array(total);
        let o = 0;
        for (const c of chunks) { all.set(c, o); o += c.length; }
        const heard = startIdx >= 0;
        let part = all;
        let reason = why === 'stopped' || why === 'hidden' ? (heard ? why : 'none') : why;
        if (heard) {
          const pad = Math.round(0.2 * rate);
          part = all.subarray(Math.max(0, startIdx - pad), Math.min(total, lastLoudEnd + pad));
        } else reason = 'none';
        const lv = levels(all);
        if (!heard) return finish({ reason, heardSpeech: false, samples: new Float32Array(0), ms: Math.round((total / rate) * 1000), peak: lv.peak, rms: lv.rms, sampleRate: rate, worklet, tracks, gumMs });
        const s16 = resample(part, rate);
        finish({ reason, heardSpeech: true, samples: s16, orig: part, wav: encodeWav(s16), ms: Math.round((s16.length / TARGET_RATE) * 1000), peak: levels(part).peak, rms: levels(part).rms, sampleRate: rate, worklet, tracks, gumMs });
      }
      end = (why) => finishNow(why);
      if (stopReason) end(stopReason);
    } catch (e) {
      release();
      if (current === ctrl) current = null;
      finish({ error: 'error', name: String(e && e.name || e) });
    }
  }, (e) => {
    setSession('playback');
    if (current === ctrl) current = null;
    const n = e && e.name;
    finish({ error: ['NotAllowedError', 'SecurityError', 'PermissionDeniedError'].includes(n) ? 'denied' : ['NotFoundError', 'DevicesNotFoundError'].includes(n) ? 'no-mic' : 'error', name: n });
  });

  function empty(reason) { return { reason, heardSpeech: false, samples: new Float32Array(0), ms: 0, peak: 0, rms: 0, sampleRate: ctx.sampleRate, worklet: false }; }
  return ctrl;
}

// Play the child's recording back. Primary: the shared <audio> element on the WAV (ignores the silent switch).
// Fallback: Web Audio at the context's own rate. Resolves { ok, method: 'element'|'webaudio'|'none', outcome, ... } and never
// rejects; the fields are what the diagnostics log. Waits for the mic to be fully released first.
function playElement(url, ms) {
  return new Promise((resolve) => {
    const el = sharedElement();
    let done = false;
    const fin = (outcome, extra = {}) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      el.onended = null;
      el.onerror = null;
      try { el.pause(); } catch { /* ignore */ }
      resolve({ outcome, ready: el.readyState, errCode: el.error ? el.error.code : undefined, ...extra });
    };
    const timer = setTimeout(() => fin('timeout'), ms + 2000);
    el.onended = () => fin('ended');
    el.onerror = () => fin('error', { err: el.error ? `MediaError ${el.error.code}` : 'error' });
    try {
      el.src = url;
      el.volume = 1;
      el.muted = false;
      try { el.currentTime = 0; } catch { /* ignore */ }
      const p = el.play();
      if (p && p.catch) p.catch((e) => fin('rejected', { err: `${e && e.name}: ${e && e.message}` }));
    } catch (e) { fin('error', { err: `${e && e.name}: ${e && e.message}` }); }
  });
}

async function playWebAudio(res) {
  const ctx = audioContext();
  if (!ctx) return { outcome: 'error', err: 'no AudioContext' };
  await Promise.race([ctx.resume().catch(() => {}), sleep(500)]);
  if (ctx.state !== 'running') return { outcome: 'error', err: `context ${ctx.state}` };
  try {
    const x = res.orig && res.sampleRate === ctx.sampleRate ? res.orig : resample(res.samples, TARGET_RATE, ctx.sampleRate);
    const buf = ctx.createBuffer(1, x.length, ctx.sampleRate);
    buf.copyToChannel(x, 0);
    const src = ctx.createBufferSource();
    src.buffer = buf;
    src.connect(ctx.destination);
    return await new Promise((resolve) => {
      let fin = false;
      const done = (outcome) => { if (fin) return; fin = true; clearTimeout(timer); resolve({ outcome }); };
      const timer = setTimeout(() => done('timeout'), (x.length / ctx.sampleRate) * 1000 + 800);
      src.onended = () => done('ended');
      src.start(0);
    });
  } catch (e) { return { outcome: 'error', err: `${e && e.name}: ${e && e.message}` }; }
}

export async function playRecording(res) {
  const t0 = performance.now();
  const hk = testHooks();
  if (hk) hk.plays.push({ samples: res.samples.length, rate: TARGET_RATE, at: Math.round(t0) });
  const ctx = audioContext();
  const info = { ok: false, method: 'none', outcome: 'failed', ms: res.ms, ctxBefore: ctx ? ctx.state : 'none', session: sessionType(), tried: '' };
  setSession('playback');
  await sleep(120); // the microphone is already released; let the audio route settle
  const tried = [];
  if (res.wav) {
    const url = URL.createObjectURL(res.wav);
    const r = await playElement(url, res.ms);
    try { sharedElement().removeAttribute('src'); sharedElement().load(); } catch { /* ignore */ } // detach before revoking, or the element tries to reload it
    URL.revokeObjectURL(url);
    tried.push(`element:${r.outcome}`);
    if (r.outcome === 'ended' || r.outcome === 'timeout') Object.assign(info, { ok: true, method: 'element', outcome: r.outcome }, { ready: r.ready });
    else Object.assign(info, { ready: r.ready, errCode: r.errCode, err: r.err });
  }
  if (!info.ok) {
    const r = await playWebAudio(res);
    tried.push(`webaudio:${r.outcome}`);
    if (r.outcome === 'ended' || r.outcome === 'timeout') Object.assign(info, { ok: true, method: 'webaudio', outcome: r.outcome });
    else info.err = r.err || info.err;
  }
  info.tried = tried.join(' > ');
  info.took = Math.round(performance.now() - t0);
  info.ctxAfter = ctx ? ctx.state : 'none';
  info.sessionAfter = sessionType();
  if (hk) (hk.playInfo ||= []).push({ ...info });
  return info;
}
