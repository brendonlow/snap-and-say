// "Say it!" screen: tap the mic, say the word, hear yourself played back, and get stars.
// Server mode: the game records with its own recorder (recorder.js) and the Mac grades the WAV.
// Local mode (phone only): the phone's own speech recogniser (listen.js) grades, and the child's own recording is played back
// whenever the phone allows both at once; what the phone can do is learned per device. The child never grades themselves.
import { api, isLocal } from './api.js';
import { h, sticker, stars, confetti, sleep } from './ui.js';
import { go, back } from './router.js';
import { S, ensureProfile, cachedProfile, lang, wordT, showEn, phrase, say, sayWord, photoFor } from './state.js';
import { speak, cancelSpeech, reviveAudio, chime } from './speech.js';
import { record, playRecording, recorderSupported, testHooks } from './recorder.js';
import { startAttempt } from './diag.js';
import { startTurn, planMode, rememberMode, sayState, setupError, listenSupported, markLangNoRecog, langUnsupportedError } from './listen.js';
import { gradeSpeech, loadReadings } from './score.js';

// Grown-up notes shown once (per page load for the Dictation card, once ever for the no-recognition note).
const DICTATION_CARD = 'To get stars on iPhone: Settings → General → Keyboard → turn on Enable Dictation, and allow Microphone and Speech Recognition for this site.';
const NOAPI_NOTE = 'Stars need Safari on iPhone/iPad or Chrome on Android.';
let dictationShown = false;
const noteOnce = (key) => { try { if (localStorage.getItem(key)) return false; localStorage.setItem(key, '1'); } catch { /* ignore */ } return true; };
const card = (id, text) => h('div', { class: 'card hint-card', id }, h('p', { class: 'hint-title' }, '👩‍👧 Grown-ups'), h('p', null, text));

const GRADE_TIMEOUT_MS = 25000;
const STOP_GUARD_MS = 400; // the stop button appears where the start button was: a double tap on the mic must not stop the recording at once
const withTimeout = (p, ms) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), ms))]);

export async function sayScreen(el, wordId) {
  // Do not wait for a find still being saved (leaving the reveal): photoFor() falls back to the snap's own photo, and finish() waits for the save itself.
  if (!cachedProfile() && !(await ensureProfile())) { go('who', null, true); return; }
  const word = S.words.get(wordId);
  if (!word) { go('home', null, true); return; }
  const t = wordT(word);
  const l = lang();
  const hk = testHooks();
  let dead = false;
  let busy = false;
  let attempts = 0; // graded rounds
  let silent = 0; // silent rounds
  let misses = 0; // local mode: rounds where the word was not said (0 stars)
  let att = null; // open diagnostics attempt
  let rec = null;
  let turn = null; // local mode: the running listen/record turn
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

  if (isLocal()) loadReadings(l.id).catch(() => {}); // Mandarin/Cantonese are graded by sound: fetch the tables early
  const set = (...kids) => { if (!dead) status.replaceChildren(...kids.filter(Boolean)); };
  const refreshHealth = () => {
    Promise.resolve(api.health()).then((hl) => { graderReady = hl && hl.grader ? !!hl.grader.ready : null; }).catch(() => { graderReady = null; });
  };
  refreshHealth();

  async function round() {
    busy = false;
    // The mic is there from the start (a tap during the prompt cancels the speech first, see onTap); only the words change when the
    // prompt ends. The button is never rebuilt under a finger.
    tapStage('Listen…');
    await say('yourTurn', { word });
    if (dead || busy) return;
    const msg = status.querySelector('#say-msg');
    if (msg && status.querySelector('#mic.tap')) msg.textContent = 'Tap and say it!';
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
    if (isLocal()) return onTapLocal();
    if (!att || !att.open) att = startAttempt({ lang: l.id, wordId: word.id, hasApi: recorderSupported() });
    const a = att;
    refreshHealth();
    const ring = h('span', { class: 'lvl-ring' });
    const tStart = performance.now();
    let lvl = 0;
    rec = record({
      onLevel: (rms) => { lvl = Math.max(rms * 7, lvl * 0.7); ring.style.setProperty('--lvl', (1 + Math.min(lvl, 0.7)).toFixed(2)); },
    });
    a.ev('record-start');
    set(h('button', { class: 'micbtn listening', type: 'button', id: 'mic', 'aria-label': 'Tap to stop', onclick: () => { if (performance.now() - tStart > STOP_GUARD_MS) rec && rec.stop(); } }, ring, '🎤'),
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

  // ---- local mode ----
  // Everything that needs a gesture (recogniser start, getUserMedia, priming the audio element, AudioContext resume) happens
  // synchronously in this tap, inside startTurn().
  function onTapLocal() {
    const plan = planMode(l.bcp47);
    if (!att || !att.open) att = startAttempt({ lang: l.id, wordId: word.id, hasApi: listenSupported() });
    const a = att;
    a.set({ mode: plan.mode, order: plan.mode === 'both' ? plan.order : null, probe: plan.probe, recognition: listenSupported() && !plan.langNoRecog, ...(plan.langNoRecog ? { langNoRecog: l.bcp47 } : {}) });
    if (!listenSupported() && noteOnce('snapsay.note.noapi')) notes.push(card('say-noapi', NOAPI_NOTE));
    if (plan.langNoRecog) langNote();
    const ring = h('span', { class: 'lvl-ring' });
    const tStart = performance.now();
    let lvl = 0;
    turn = startTurn({
      mode: plan.mode, order: plan.order, lang: l.bcp47,
      onLevel: (rms) => { lvl = Math.max(rms * 7, lvl * 0.7); ring.style.setProperty('--lvl', (1 + Math.min(lvl, 0.7)).toFixed(2)); },
      onEvent: (e) => { const { t, type, ...rest } = e; a.ev('rec-' + type, { at: t, ...rest }); },
    });
    a.ev('turn-start', { mode: plan.mode, order: plan.order });
    set(h('button', { class: 'micbtn listening', type: 'button', id: 'mic', 'aria-label': 'Tap to stop', onclick: () => { if (performance.now() - tStart > STOP_GUARD_MS) turn && turn.stop(); } }, ring, '🎤'),
      h('p', { class: 'say-msg', id: 'say-msg' }, "I'm listening…"),
      h('p', { class: 'say-sub' }, "Tap when you're done"));
    turn.done.then((t) => afterTurn(t, plan, a));
  }

  const notes = []; // grown-up cards waiting to be shown on the next screen
  const takeNotes = () => notes.splice(0);
  // A language this phone cannot recognise (Nepali on iPhone/iPad): the child records and hears themselves, no stars. One quiet note for grown-ups, once per language.
  const langNote = () => { if (noteOnce('snapsay.note.noRecog.' + l.bcp47)) notes.push(card('say-lang-norecog', `Stars for ${l.name} need Chrome on an Android phone. On this device your child can still say the word and hear themselves.`)); };

  const micProblem = (res, a) => {
    a.ev('permission', { result: res.error, name: res.name });
    a.end(res.error === 'denied' ? 'denied' : 'error');
    const c = card('say-denied', res.error === 'denied'
      ? 'Allow the microphone for this site: aA → Website Settings → Microphone → Allow. Then tap the mic again.'
      : "This phone's microphone can't be used here. Try Safari, and check that no other app is using the microphone.");
    tapStage(res.error === 'denied' ? 'I need the microphone' : 'No microphone found', [c]);
  };

  async function afterTurn(t, plan, a) {
    turn = null;
    if (dead) return;
    const { L, R } = t;
    if (hk) hk.times.recordEnd = Math.round(performance.now());
    const words = !!(L && L.ok);
    const rOk = !!(R && !R.error);
    const rHeard = rOk && R.heardSpeech;
    if (R) {
      a.set({ recorder: R.error ? { error: R.error, name: R.name } : { ms: R.ms, peak: +R.peak.toFixed(3), rms: +R.rms.toFixed(3), reason: R.reason, heard: R.heardSpeech, rate: R.sampleRate, worklet: R.worklet, tracks: R.tracks, gumMs: R.gumMs } });
      a.ev(R.error ? 'permission' : 'recorded', R.error ? { result: R.error, name: R.name } : { ms: R.ms, peak: +R.peak.toFixed(3), rms: +R.rms.toFixed(3), reason: R.reason, heard: R.heardSpeech });
    }
    if (L) a.set({ recogniser: { ok: L.ok, error: L.error || null, why: L.why, ms: L.ms, alts: L.alts } });

    // The recogniser does not know this language: remember that for this language only (never the phone-wide say mode), and play back only.
    if (L && !words && langUnsupportedError(L.error)) {
      markLangNoRecog(l.bcp47);
      langNote();
      a.set({ decision: 'lang-no-recog' });
      if (R && R.error && R.error !== 'cancelled') return micProblem(R, a);
      if (rHeard) return localFlow(R, a, 'lang-no-recog');
      if (!R) { a.end('lang-no-recog'); return tapStage('Tap and say it!', takeNotes()); }
      return silentRound(a);
    }

    // The recogniser says this phone is not set up for it: explain once, then play back only (re-probed on the next visit).
    if (L && !words && setupError(L.error)) {
      sayState.mode = 'record-only';
      sayState.probe = false;
      if (!dictationShown) { dictationShown = true; notes.push(card('say-dictation', DICTATION_CARD)); }
      a.set({ decision: 'dictation' });
      if (rHeard) { a.end('dictation'); return localFlow(R, a); }
      a.end('dictation');
      return tapStage('Tap and say it!', takeNotes());
    }

    if (plan.mode === 'record-only') {
      if (R.error) { if (R.error === 'cancelled') return; return micProblem(R, a); }
      if (!rHeard) return silentRound(a);
      a.set({ decision: 'record-only' });
      return localFlow(R, a);
    }

    if (words) {
      let playback = false;
      if (plan.mode === 'both') {
        playback = rHeard;
        if (rHeard) rememberMode('both', plan.order);
        else if (!(R && R.error === 'denied')) rememberMode('recognise-only');
        a.set({ decision: rHeard ? 'both-ok' : 'recorder-silent' });
      } else {
        if (plan.probe) rememberMode('recognise-only'); // the retry worked: this phone grades but cannot also record
        sayState.probe = false;
        a.set({ decision: plan.probe ? 'recognise-only-after-conflict' : 'recognise-only' });
      }
      return gradedFlow(t, a, playback);
    }

    // No words from the recogniser.
    if (plan.mode === 'both' && rHeard) {
      // The recorder clearly captured speech but the recogniser did not: the two probably cannot share the microphone.
      sayState.mode = 'recognise-only';
      sayState.probe = true;
      // The child still gets their own voice back this turn (no dead end); the next tap tries the recogniser alone.
      a.set({ decision: 'conflict', recogniserError: L.error || 'none' });
      return localFlow(R, a, 'conflict');
    }
    if (plan.mode === 'recognise-only' && plan.probe) {
      // Recognition alone failed too: play back only for now, and look again in a week.
      sayState.mode = 'record-only';
      sayState.probe = false;
      rememberMode('record-only', null, { days: 7 });
      a.set({ decision: 'record-only-after-probe' });
      a.end('silent');
      return tapStage("Let's try another way — tap and say it!");
    }
    if (R && R.error && R.error !== 'cancelled') return micProblem(R, a);
    a.set({ decision: 'nothing-heard' });
    return silentRound(a);
  }

  // Grade with the phone's transcripts: [recording playback] -> model voice -> stars -> praise -> save.
  async function gradedFlow(t, a, withPlayback) {
    const { L, R } = t;
    if (withPlayback) {
      set(h('div', { class: 'big-emoji speaker' }, '🔊'), h('p', { class: 'say-msg', id: 'say-msg' }, 'You said:'));
      const pb = await playRecording(R);
      a.ev('playback', pb);
      a.set({ playback: pb.ok ? pb.method : 'failed' });
      if (dead) return;
      if (!pb.ok) {
        set(h('div', { class: 'big-emoji' }, '🔇'), h('p', { class: 'say-msg', id: 'say-msg' }, "I couldn't play your voice — check the phone isn't on silent"));
        await sleep(2600);
        if (dead) return;
      }
    } else a.set({ playback: 'skipped' });
    reviveAudio(); // the mic and recogniser are off: make sure speech output is audible again
    await loadReadings(l.id).catch(() => false);
    // Stars come from the recogniser's FINAL result (else only its last interim), never from an earlier guess. See score.js gradeSpeech.
    const g = gradeSpeech({ final: L.final, last: L.last }, wordT(word), l.id);
    a.set({ grade: { stars: g.stars, reason: g.reason, heard: g.heard } });
    a.ev('graded', { stars: g.stars, reason: g.reason, heard: g.heard, alts: L.alts.slice(0, 8) });
    if (g.stars === 0) return notQuite(g, a);
    set(h('div', { class: 'big-emoji pulse' }, '🎧'), h('p', { class: 'say-msg', id: 'say-msg' }, 'Now listen:'));
    await sayWord(word);
    if (dead) return;
    a.end(withPlayback ? 'graded' : 'graded-noplayback', g.stars);
    return finish(g);
  }

  // Local mode, the word was not said: no stars, no praise, nothing saved. Say what was heard, play the word again, offer another go.
  async function notQuite(g, a) {
    misses++;
    a.end('not-quite', 0);
    const isZh = l.id === 'zh' || l.id === 'yue';
    const lines = () => [
      h('p', { class: 'say-heard', id: 'say-notquite' }, 'Not quite — I heard: ', h('b', null, g.heard || '…')),
      isZh && (g.heardSounds || g.targetSounds) ? h('p', { class: 'say-heard', id: 'say-sounds' }, `Sounds: ${g.heardSounds || '-'} · word: ${g.targetSounds || '-'}`) : null];
    set(h('div', { class: 'big-emoji wobble' }, '🤔'), ...lines(), h('p', { class: 'say-msg', id: 'say-msg' }, 'Listen and try again!'));
    await say('tryAgain');
    if (dead) return;
    await sayWord(word);
    if (dead) return;
    tapStage('Tap and try again!', [...lines(), misses >= 3 && h('div', { class: 'actions' }, h('button', { class: 'btn btn-teal', type: 'button', id: 'btn-done', onclick: () => back('home') }, '✓ Done'))]);
  }

  // Record-only: play the child back, the model voice says the word, then a kind line. No stars.
  async function localFlow(res, a, path = 'recorded') {
    set(h('div', { class: 'big-emoji speaker' }, '🔊'), h('p', { class: 'say-msg', id: 'say-msg' }, 'You said:'));
    const pb = await playRecording(res);
    a.ev('playback', pb);
    a.set({ playback: pb.ok ? pb.method : 'failed' });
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
    a.end(path);
    set(h('div', { class: 'big-emoji pop-in' }, '🌟'),
      h('p', { class: 'say-msg', id: 'say-msg' }, 'Great talking!'),
      h('div', { class: 'actions' },
        h('button', { class: 'btn btn-coral', type: 'button', id: 'btn-again', onclick: round }, '🎤 Again'),
        h('button', { class: 'btn btn-teal', type: 'button', id: 'btn-done', onclick: () => back('home') }, '✓ Done')),
      ...takeNotes());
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
    tapStage(msg, takeNotes());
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
    const nearMiss = isLocal() && n === 1; // local mode: 1 star = close but not there yet: no praise, just try again
    const praise = nearMiss ? phrase('tryAgain').text : phrase('praise').text;
    reviveAudio();
    const isZh = l.id === 'zh' || l.id === 'yue';
    set(h('div', { class: 'result-stars' }, stars(n, 'xl pop-in')),
      h('p', { class: 'say-heard', id: 'say-heard' }, 'I heard: ', h('b', null, g.heard || '…')),
      isZh && (g.heardSounds || g.targetSounds) ? h('p', { class: 'say-heard', id: 'say-sounds' }, `Sounds: ${g.heardSounds || '-'} · word: ${g.targetSounds || '-'}`) : null,
      h('p', { class: 'say-msg', id: 'say-praise' }, nearMiss ? 'Almost! Listen and try again.' : praise));
    if (n === 3) { confetti(30); chime('ok'); }
    Promise.resolve(S.pendingFind).catch(() => {}).then(() => api.saveStars(S.profile.id, { wordId: word.id, lang: l.id, stars: n }))
      .then((f) => { S.profile.finds[word.id] = f; })
      .catch(() => { /* stars stay local to this screen if the server is away */ });
    speak(praise, l.bcp47);
    await sleep(700);
    if (dead) return;
    status.append(h('div', { class: 'actions' },
      (attempts < 2 || nearMiss) && h('button', { class: 'btn btn-coral', type: 'button', id: 'btn-again', onclick: round }, '🎤 Again'),
      h('button', { class: 'btn btn-teal', type: 'button', id: 'btn-done', onclick: () => back('home') }, '✓ Done')));
  }

  round();
  return () => {
    dead = true;
    if (rec) rec.cancel(); // release the microphone
    if (turn) turn.cancel(); // local mode: abort the recogniser and release the microphone
    cancelSpeech();
    if (att && att.open) att.end('abandoned');
  };
}
