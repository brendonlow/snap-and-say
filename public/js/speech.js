// Text-to-speech, speech recognition, recording, chimes and spoken-word scoring.
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const synth = 'speechSynthesis' in window ? window.speechSynthesis : null;
const AC = window.AudioContext || window.webkitAudioContext;

let voices = [];
let audioCtx = null;
let unlocked = false;
let noVoiceHandler = null;

function loadVoices() {
  if (synth) voices = synth.getVoices() || [];
}
if (synth) {
  loadVoices();
  try { synth.addEventListener('voiceschanged', loadVoices); } catch { synth.onvoiceschanged = loadVoices; }
}

export function onNoVoice(fn) { noVoiceHandler = fn; }

function voicesReady() {
  if (!synth || voices.length) return Promise.resolve();
  return new Promise((resolve) => {
    const t = setTimeout(done, 1500);
    function done() { clearTimeout(t); loadVoices(); resolve(); }
    try { synth.addEventListener('voiceschanged', done, { once: true }); } catch { /* timeout covers it */ }
  });
}

const norm = (l) => String(l || '').toLowerCase().replace(/_/g, '-');

// How acceptable a voice language is for the wanted one: 0 = never use it, higher = better.
// Cantonese and Mandarin must never be read by each other's voices.
const isYue = (l) => l.startsWith('yue') || l.split('-').includes('hk');
function langTier(want, l) {
  if (want === 'zh-hk') return l === 'zh-hk' || l.startsWith('yue') ? 1 : 0;
  if (want === 'zh-cn') {
    if (!l.startsWith('zh') || isYue(l)) return 0;
    return l === 'zh-cn' ? 3 : 1;
  }
  if (want === 'en-au') {
    if (l === 'en-au') return 3;
    if (l === 'en-gb') return 2;
    return l.split('-')[0] === 'en' ? 1 : 0;
  }
  return l === want ? 2 : l.split('-')[0] === want.split('-')[0] ? 1 : 0;
}

export function pickVoice(bcp47, list = voices) {
  const want = norm(bcp47);
  let best = null;
  let bestScore = -1;
  for (const v of list) {
    const l = norm(v.lang);
    const tier = langTier(want, l);
    if (!tier) continue;
    const s = tier * 100 + (/premium/i.test(v.name) ? 6 : 0) + (/enhanced/i.test(v.name) ? 4 : 0) + (v.localService ? 1 : 0);
    if (s > bestScore) { best = v; bestScore = s; }
  }
  return best;
}

// Call from the first tap: iOS only allows audio after a user gesture.
export function unlock() {
  if (unlocked) return;
  unlocked = true;
  try {
    if (AC) {
      audioCtx = audioCtx || new AC();
      audioCtx.resume();
      const src = audioCtx.createBufferSource();
      src.buffer = audioCtx.createBuffer(1, 1, 22050);
      src.connect(audioCtx.destination);
      src.start(0);
    }
  } catch { /* ignore */ }
  try {
    if (synth) {
      const u = new SpeechSynthesisUtterance(' ');
      u.volume = 0;
      synth.speak(u);
    }
  } catch { /* ignore */ }
}

export function cancelSpeech() {
  speakSeq++; // a speak() still waiting for its clip index must not start afterwards
  stopClip();
  try { synth?.cancel(); } catch { /* ignore */ }
}

// ---- pre-recorded voice clips ----
// Languages whose text-to-speech is pre-generated (tools/build-audio.mjs) and played from audio/<lang>/<hash>.m4a, so they sound the
// same on every device, with or without a voice installed. Keyed by the first part of the BCP-47 tag. Everything else is untouched.
const CLIP_LANGS = { ne: 'audio/ne/' };
const clipLangOf = (bcp47) => { const p = norm(bcp47).split('-')[0]; return Object.hasOwn(CLIP_LANGS, p) ? p : null; };
const clipSets = new Map(); // lang -> { promise, map: Map(text -> file) | null, base: URL, failedAt }
let speakSeq = 0;
let activeClip = null; // { stop() } while a clip is playing
let clipsWanted = false; // a clip language is in use: keep the shared element primed by taps
let primed = false;

// ONE <audio> element for clips and for playing back the child's recording (recorder.js uses this same one). iOS only lets an element
// play without a gesture if that same element was started inside one, and the silent switch mutes Web Audio but not this.
let sharedEl = null;
export function sharedAudioElement() {
  if (!sharedEl) {
    sharedEl = new Audio();
    sharedEl.setAttribute('playsinline', '');
    sharedEl.preload = 'auto';
  }
  return sharedEl;
}

let silentUrl = null;
function silentWavUrl() {
  if (silentUrl) return silentUrl;
  const n = 800, b = new DataView(new ArrayBuffer(44 + n * 2));
  const str = (o, t) => { for (let i = 0; i < t.length; i++) b.setUint8(o + i, t.charCodeAt(i)); };
  str(0, 'RIFF'); b.setUint32(4, 36 + n * 2, true); str(8, 'WAVEfmt '); b.setUint32(16, 16, true); b.setUint16(20, 1, true); b.setUint16(22, 1, true);
  b.setUint32(24, 8000, true); b.setUint32(28, 16000, true); b.setUint16(32, 2, true); b.setUint16(34, 16, true); str(36, 'data'); b.setUint32(40, n * 2, true);
  return (silentUrl = URL.createObjectURL(new Blob([b.buffer], { type: 'audio/wav' })));
}

// Runs inside every tap while a clip language is in use, until it has worked once: start the shared element on a silent clip.
function primeFromTap() {
  if (primed || !clipsWanted) return;
  const el = sharedAudioElement();
  if (!el.paused || activeClip) return; // something is playing through it right now
  try {
    el.src = silentWavUrl();
    el.volume = 1;
    el.muted = false;
    const p = el.play();
    if (p && p.then) p.then(() => { primed = true; try { el.pause(); } catch { /* ignore */ } }).catch(() => {});
  } catch { /* ignore */ }
}

// Call when a profile in language `bcp47` becomes active (state.js does): loads the clip index in the background, starts priming the
// element from taps, and asks the service worker to cache the clips for offline use. Does nothing for other languages.
export function prepareSpeech(bcp47) {
  const lang = clipLangOf(bcp47);
  if (!lang) return;
  if (!clipsWanted) {
    clipsWanted = true;
    for (const ev of ['pointerdown', 'touchend', 'click']) document.addEventListener(ev, primeFromTap, { capture: true, passive: true });
  }
  loadClips(lang);
}

function loadClips(lang) {
  const old = clipSets.get(lang);
  if (old && !(old.failedAt && Date.now() - old.failedAt > 60000)) return old.promise;
  const set = { map: null, failedAt: 0, base: new URL('../' + CLIP_LANGS[lang], import.meta.url), promise: null };
  clipSets.set(lang, set);
  set.promise = fetch(new URL('index.json', set.base))
    .then((r) => (r.ok ? r.json() : Promise.reject(new Error('index ' + r.status))))
    .then((j) => {
      const map = new Map(Object.entries((j && j.clips) || {}));
      if (!map.size) throw new Error('empty index');
      set.map = map;
      warmClips(lang, set);
      return set;
    })
    .catch(() => { set.failedAt = Date.now(); return null; });
  return set.promise;
}
const clipsAvailable = (lang) => !!clipSets.get(lang)?.map;

// Tell the service worker (static build, online only) to keep every clip for this language for offline use.
function warmClips(lang, set) {
  try {
    if (navigator.onLine === false || !navigator.serviceWorker) return;
    const urls = [...set.map.values()].map((f) => new URL(f, set.base).href);
    navigator.serviceWorker.getRegistration().then((reg) => { reg?.active?.postMessage({ type: 'warm-audio', lang, base: set.base.href, urls }); }).catch(() => {});
  } catch { /* ignore */ }
}

function stopClip() {
  if (activeClip) activeClip.stop();
}

// Resolves 'played' | 'stopped' (cancelled or replaced: say nothing more) | 'failed' | 'missing' (no clip for this text).
async function tryClip(lang, text, rate, seq) {
  const set = await Promise.race([loadClips(lang), sleep(2000).then(() => null)]);
  if (seq !== speakSeq) return 'stopped';
  const file = set && set.map && set.map.get(text);
  if (!file) return 'missing';
  const out = await playClip(new URL(file, set.base).href, rate);
  if (typeof window.__clips !== 'undefined') window.__clips.push({ text, file, outcome: out });
  return out;
}

function playClip(url, rate) {
  return new Promise((resolve) => {
    const el = sharedAudioElement();
    let done = false;
    let startTimer = 0;
    let endTimer = 0;
    const on = {
      ended: () => fin('played'),
      error: () => fin('failed'),
      playing: () => {
        clearTimeout(startTimer);
        clearTimeout(endTimer);
        endTimer = setTimeout(() => fin('failed'), ((el.duration > 0 && isFinite(el.duration) ? el.duration : 8) / Math.max(0.5, el.playbackRate || 1) + 3) * 1000);
      },
    };
    const ctl = { stop: () => fin('stopped') };
    function fin(outcome) {
      if (done) return;
      done = true;
      clearTimeout(startTimer);
      clearTimeout(endTimer);
      for (const [ev, fn] of Object.entries(on)) el.removeEventListener(ev, fn);
      if (activeClip === ctl) activeClip = null;
      if (outcome !== 'played') { try { el.pause(); } catch { /* ignore */ } }
      try { el.defaultPlaybackRate = 1; el.playbackRate = 1; } catch { /* ignore */ }
      resolve(outcome);
    }
    activeClip = ctl;
    for (const [ev, fn] of Object.entries(on)) el.addEventListener(ev, fn);
    startTimer = setTimeout(() => fin('failed'), 6000);
    try {
      // After the mic the session may still be 'auto': playback keeps the clip audible with the silent switch on (recorder.js does the same).
      const as = navigator.audioSession;
      if (as && as.type !== 'playback' && as.type !== 'play-and-record') as.type = 'playback';
    } catch { /* ignore */ }
    try {
      const pr = Math.min(1.5, Math.max(0.5, rate / 0.85)); // the default speech rate (0.85) is normal speed; the slow button asks for less
      el.src = url;
      el.volume = 1;
      el.muted = false;
      el.defaultPlaybackRate = pr; // setting src resets playbackRate to this
      el.playbackRate = pr;
      const p = el.play();
      if (p && p.catch) p.catch(() => fin('failed'));
    } catch { fin('failed'); }
  });
}

export async function speak(text, bcp47, { rate = 0.85 } = {}) {
  // Test hook, only active with ?spokenLog=1: records every phrase handed to speech.
  if (text && new URLSearchParams(location.search).get('spokenLog') === '1') { (window.__spoken = window.__spoken || []).push({ text, lang: bcp47 }); window.__clips = window.__clips || []; }
  if (!text) return;
  const seq = ++speakSeq;
  stopClip(); // a new speak stops a clip that is still playing
  const clipLang = clipLangOf(bcp47);
  if (clipLang) {
    prepareSpeech(bcp47);
    const out = await tryClip(clipLang, text, rate, seq);
    if (out === 'played' || out === 'stopped') return;
    // 'missing' or 'failed': fall through to the device voice for this one utterance
  }
  if (!synth) return;
  await voicesReady();
  const voice = pickVoice(bcp47);
  if (!voice && noVoiceHandler && !(clipLang && clipsAvailable(clipLang))) {
    const key = 'snapsay.novoice.' + bcp47;
    let seen = false;
    try { seen = !!localStorage.getItem(key); localStorage.setItem(key, '1'); } catch { /* ignore */ }
    if (!seen) noVoiceHandler(bcp47);
  }
  try { synth.cancel(); } catch { /* ignore */ }
  await sleep(60);
  return new Promise((resolve) => {
    let finished = false;
    const fin = () => { if (finished) return; finished = true; clearTimeout(timer); resolve(); };
    const timer = setTimeout(fin, 2500 + (text.length * 300) / rate);
    try {
      const u = new SpeechSynthesisUtterance(text);
      u.lang = bcp47;
      if (voice) u.voice = voice;
      u.rate = rate;
      u.pitch = 1.05;
      u.onend = fin;
      u.onerror = fin;
      synth.speak(u);
      if (synth.paused) synth.resume();
    } catch { fin(); }
  });
}

export function chime(kind = 'new') {
  if (!unlocked || !AC) return;
  try {
    audioCtx = audioCtx || new AC();
    audioCtx.resume?.();
    const t0 = audioCtx.currentTime + 0.02;
    const notes = kind === 'new' ? [523.25, 659.25, 783.99, 1046.5] : [659.25, 880];
    notes.forEach((f, i) => {
      const o = audioCtx.createOscillator();
      const g = audioCtx.createGain();
      const s = t0 + i * 0.11;
      o.type = 'triangle';
      o.frequency.value = f;
      g.gain.setValueAtTime(0, s);
      g.gain.linearRampToValueAtTime(0.25, s + 0.02);
      g.gain.exponentialRampToValueAtTime(0.001, s + 0.5);
      o.connect(g).connect(audioCtx.destination);
      o.start(s);
      o.stop(s + 0.55);
    });
  } catch { /* ignore */ }
}

// ---- audio helpers shared with the recorder ----
// The one AudioContext (created/resumed inside a tap so iOS lets it run). The child's recording plays through it too.
export function audioContext() {
  if (!AC) return null;
  audioCtx = audioCtx || new AC();
  try { audioCtx.resume(); } catch { /* ignore */ }
  return audioCtx;
}

// iOS can leave speech output quiet after the microphone was in use: reset synthesis and the audio context.
export function reviveAudio() {
  try { if (navigator.audioSession) navigator.audioSession.type = 'playback'; } catch { /* ignore */ }
  try { synth?.cancel(); synth?.resume(); } catch { /* ignore */ }
  try { audioCtx?.resume?.(); } catch { /* ignore */ }
}

export async function chosenVoice(bcp47) {
  await voicesReady();
  return pickVoice(bcp47);
}
