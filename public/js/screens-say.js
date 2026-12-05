// "Say it!" screen: tap the mic, say the word, hear yourself played back, and get stars graded by the Mac.
// The game records with its own recorder (recorder.js); the child never grades themselves and no browser speech API is used.
import { api, isLocal } from './api.js';
import { h, sticker, stars, confetti, sleep } from './ui.js';
import { go, back } from './router.js';
import { S, ensureProfile, lang, wordT, showEn, phrase, say, sayWord, photoFor } from './state.js';
import { speak, cancelSpeech, reviveAudio, chime } from './speech.js';
import { record, playRecording, recorderSupported, testHooks } from './recorder.js';
import { startAttempt } from './diag.js';

const GRADE_TIMEOUT_MS = 25000;
const withTimeout = (p, ms) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), ms))]);

export async function sayScreen(el, wordId) {
  if (!(await ensureProfile())) { go('who', null, true); return; }
  const word = S.words.get(wordId);
  if (!word) { go('home', null, true); return; }
  const t = wordT(word);
  const l = lang();
  const hk = testHooks();
  let dead = false;
  let busy = false;
  let attempts = 0; // graded rounds
  let silent = 0; // silent rounds
  let att = null; // open diagnostics attempt
  let rec = null;
  let graderReady = null; // from /api/health: true | false | null (unknown)
  const status = h('div', { class: 'say-status', 'aria-live': 'polite' });

  el.replaceChildren(
    h('div', { class: 'topbar' }, h('button', { class: 'iconbtn', type: 'button', id: 'say-back', 'aria-label': 'Back', onclick: () => back('home') }, '←')),
    h('div', { class: 'say-head' },
      sticker({ photo: photoFor(word.id), emoji: word.emoji, id: word.id, cls: 'sticker-md' }),
      h('div', { class: 'word' }, t.w),
      t.r && h('div', { class: 'rom' }, t.r),
      showEn(word) && h('div', { class: 'en' }, word.en)),
    status);

  const set = (...kids) => { if (!dead) status.replaceChildren(...kids.filter(Boolean)); };
  const refreshHealth = () => {
    Promise.resolve(api.health()).then((hl) => { graderReady = hl && hl.grader ? !!hl.grader.ready : null; }).catch(() => { graderReady = null; });
  };
  refreshHealth();

  async function round() {
    busy = false;
    set(h('div', { class: 'big-emoji pulse' }, '🔊'), h('p', { class: 'say-msg' }, 'Listen…'));
    await say('yourTurn', { word });
    if (dead) return;
    tapStage();
  }

  // The mic button. Recording starts synchronously inside its click handler.
  function tapStage(msg = 'Tap and say it!', extra = []) {
    busy = false;
    set(h('button', { class: 'micbtn tap', type: 'button', id: 'mic', 'aria-label': 'Tap and say it', onclick: onTap }, '🎤'),
      h('p', { class: 'say-msg', id: 'say-msg' }, msg), ...extra);
  }

  function onTap() {
    if (busy) return;
    busy = true;
    cancelSpeech(); // synchronously, so nothing talks over the child
    if (!att || !att.open) att = startAttempt({ lang: l.id, wordId: word.id, hasApi: recorderSupported() });
    const a = att;
    refreshHealth();
    const ring = h('span', { class: 'lvl-ring' });
    let lvl = 0;
    rec = record({
      onLevel: (rms) => { lvl = Math.max(rms * 7, lvl * 0.7); ring.style.setProperty('--lvl', (1 + Math.min(lvl, 0.7)).toFixed(2)); },
    });
    a.ev('record-start');
    set(h('button', { class: 'micbtn listening', type: 'button', id: 'mic', 'aria-label': 'Tap to stop', onclick: () => rec && rec.stop() }, ring, '🎤'),
      h('p', { class: 'say-msg', id: 'say-msg' }, "I'm listening…"),
      h('p', { class: 'say-sub' }, "Tap when you're done"));
    rec.done.then((res) => afterRecord(res, a));
  }

  async function afterRecord(res, a) {
    rec = null;
    if (dead) return;
    if (hk) hk.times.recordEnd = Math.round(performance.now());
    if (res.error) {
      if (res.error === 'cancelled') return;
      a.ev('permission', { result: res.error, name: res.name });
      a.end(res.error === 'denied' ? 'denied' : 'error');
      const card = h('div', { class: 'card hint-card', id: 'say-denied' },
        h('p', { class: 'hint-title' }, '👩‍👧 Grown-ups'),
        h('p', null, res.error === 'denied'
          ? 'Allow the microphone for this site: aA → Website Settings → Microphone → Allow. Then tap the mic again.'
          : "This phone's microphone can't be used here. Try Safari, and check that no other app is using the microphone."));
      return tapStage(res.error === 'denied' ? 'I need the microphone' : 'No microphone found', [card]);
    }
    a.ev('permission', { result: 'granted' });
    a.ev('recorded', { ms: res.ms, peak: +res.peak.toFixed(3), rms: +res.rms.toFixed(3), reason: res.reason, ctxRate: res.sampleRate, worklet: res.worklet });
    if (!res.heardSpeech) return silentRound(a);
    if (isLocal()) return localFlow(res, a);

    // Play the child's own recording back while the grade is fetched in parallel.
    let gradeP;
    const bytes = res.wav.size;
    if (graderReady === false || !api.grade) {
      a.ev('upload-skipped', { graderReady });
      gradeP = Promise.reject(Object.assign(new Error('grader not ready'), { status: 503 }));
    } else {
      a.ev('upload', { bytes });
      if (hk) hk.uploads.push({ bytes, at: Math.round(performance.now()) });
      if (hk) res.wav.arrayBuffer().then((b) => { const v = new DataView(b); hk.uploads[hk.uploads.length - 1].header = { riff: String.fromCharCode(...new Uint8Array(b, 0, 4)), fmt: v.getUint16(20, true), channels: v.getUint16(22, true), rate: v.getUint32(24, true), bits: v.getUint16(34, true), dataBytes: v.getUint32(40, true) }; });
      const t1 = performance.now();
      gradeP = withTimeout(Promise.resolve(api.grade(l.id, word.id, res.wav)), GRADE_TIMEOUT_MS).then((g) => ({ g, ms: Math.round(performance.now() - t1) }));
    }
    gradeP.catch(() => {}); // handled below; avoid an unhandled rejection while audio plays

    set(h('div', { class: 'big-emoji speaker' }, '🔊'), h('p', { class: 'say-msg', id: 'say-msg' }, 'You said:'));
    const pb = await playRecording(res);
    a.ev('playback', pb);
    if (dead) return;
    if (!pb.ok) {
      set(h('div', { class: 'big-emoji' }, '🔇'), h('p', { class: 'say-msg', id: 'say-msg' }, "I couldn't play your voice — check the phone isn't on silent"));
      await sleep(2600);
      if (dead) return;
    }
    set(h('div', { class: 'big-emoji pulse' }, '🎧'), h('p', { class: 'say-msg', id: 'say-msg' }, 'Now listen:'));
    reviveAudio(); // the mic was on: make sure speech output is audible again
    await sayWord(word);
    if (dead) return;

    let out;
    try {
      const first = await Promise.race([gradeP, sleep(600).then(() => null)]);
      if (!first) set(h('div', { class: 'big-emoji wobble' }, '🤔'), h('p', { class: 'say-msg', id: 'say-msg' }, 'Checking…'));
      out = await gradeP;
    } catch (e) {
      if (dead) return;
      a.ev('grade-error', { status: e && e.status, message: String(e && e.message || e) });
      a.end('no-grader');
      return noGrader();
    }
    if (dead) return;
    const g = out.g;
    a.ev('graded', { stars: g.stars, heard: g.heard, silent: !!g.silent, ms: g.ms, roundtrip: out.ms });
    if (g.silent || !g.stars) { a.end('silent'); return silentRound(null); }
    a.end('graded', g.stars);
    return finish(g);
  }

  // Local (static) build: no grading exists. Play the child back, the model voice says the word, then a kind line. No stars.
  async function localFlow(res, a) {
    set(h('div', { class: 'big-emoji speaker' }, '🔊'), h('p', { class: 'say-msg', id: 'say-msg' }, 'You said:'));
    const pb = await playRecording(res);
    a.ev('playback', pb);
    if (dead) return;
    if (!pb.ok) {
      set(h('div', { class: 'big-emoji' }, '🔇'), h('p', { class: 'say-msg', id: 'say-msg' }, "I couldn't play your voice — check the phone isn't on silent"));
      await sleep(2600);
      if (dead) return;
    }
    set(h('div', { class: 'big-emoji pulse' }, '🎧'), h('p', { class: 'say-msg', id: 'say-msg' }, 'Now listen:'));
    reviveAudio();
    await sayWord(word);
    if (dead) return;
    a.end('recorded');
    set(h('div', { class: 'big-emoji pop-in' }, '🌟'),
      h('p', { class: 'say-msg', id: 'say-msg' }, 'Great talking!'),
      h('div', { class: 'actions' },
        h('button', { class: 'btn btn-coral', type: 'button', id: 'btn-again', onclick: round }, '🎤 Again'),
        h('button', { class: 'btn btn-teal', type: 'button', id: 'btn-done', onclick: () => back('home') }, '✓ Done')));
  }

  function silentRound(a) {
    silent++;
    if (a) a.end('silent');
    const msg = "I didn't hear you — tap and try again";
    if (silent >= 3) {
      set(h('p', { class: 'say-msg', id: 'say-msg' }, "That's OK, let's try later!"),
        h('div', { class: 'actions' }, h('button', { class: 'btn btn-teal', type: 'button', id: 'btn-done', onclick: () => back('home') }, '✓ Done')));
      return;
    }
    tapStage(msg);
  }

  function noGrader() {
    set(h('div', { class: 'big-emoji' }, '😴'),
      h('p', { class: 'say-msg', id: 'say-msg' }, 'No stars this time — the listening helper is asleep'),
      h('div', { class: 'actions' },
        h('button', { class: 'btn btn-coral', type: 'button', id: 'btn-again', onclick: round }, '🎤 Again'),
        h('button', { class: 'btn btn-teal', type: 'button', id: 'btn-done', onclick: () => back('home') }, '✓ Done')));
  }

  async function finish(g) {
    const n = g.stars;
    attempts++;
    if (hk) hk.times.stars = Math.round(performance.now());
    const praise = phrase('praise').text;
    reviveAudio();
    const isZh = l.id === 'zh' || l.id === 'yue';
    set(h('div', { class: 'result-stars' }, stars(n, 'xl pop-in')),
      h('p', { class: 'say-heard', id: 'say-heard' }, 'I heard: ', h('b', null, g.heard || '…')),
      isZh && (g.heardSounds || g.targetSounds) ? h('p', { class: 'say-heard', id: 'say-sounds' }, `Sounds: ${g.heardSounds || '-'} · word: ${g.targetSounds || '-'}`) : null,
      h('p', { class: 'say-msg' }, praise));
    if (n === 3) { confetti(30); chime('ok'); }
    Promise.resolve(S.pendingFind).catch(() => {}).then(() => api.saveStars(S.profile.id, { wordId: word.id, lang: l.id, stars: n }))
      .then((f) => { S.profile.finds[word.id] = f; })
      .catch(() => { /* stars stay local to this screen if the server is away */ });
    speak(praise, l.bcp47);
    await sleep(700);
    if (dead) return;
    status.append(h('div', { class: 'actions' },
      attempts < 2 && h('button', { class: 'btn btn-coral', type: 'button', id: 'btn-again', onclick: round }, '🎤 Again'),
      h('button', { class: 'btn btn-teal', type: 'button', id: 'btn-done', onclick: () => back('home') }, '✓ Done')));
  }

  round();
  return () => {
    dead = true;
    if (rec) rec.cancel(); // release the microphone
    cancelSpeech();
    if (att && att.open) att.end('abandoned');
  };
}
