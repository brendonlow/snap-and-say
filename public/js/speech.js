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
  try { synth?.cancel(); } catch { /* ignore */ }
}

export async function speak(text, bcp47, { rate = 0.85 } = {}) {
  // Test hook, only active with ?spokenLog=1: records every phrase handed to speech.
  if (text && new URLSearchParams(location.search).get('spokenLog') === '1') (window.__spoken = window.__spoken || []).push({ text, lang: bcp47 });
  if (!synth || !text) return;
  await voicesReady();
  const voice = pickVoice(bcp47);
  if (!voice && noVoiceHandler) {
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
