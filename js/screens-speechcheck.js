// Grown-ups "Speech check": shows what this phone's speech recognition does, so grading problems can be diagnosed.
import { api, isLocal } from './api.js';
import { h, stars } from './ui.js';
import { S, wordT } from './state.js';
import { chosenVoice, cancelSpeech, reviveAudio } from './speech.js';
import { record, playRecording, recorderSupported } from './recorder.js';
import { startAttempt, readDiag } from './diag.js';
import { startTurn, listenSupported, rememberMode, forgetMode, readMode, setupError, langNoRecog, markLangNoRecog, forgetLangNoRecog, langUnsupportedError } from './listen.js';
import { gradeSpeech, loadReadings } from './score.js';

const hhmmss = (iso) => { try { return new Date(iso).toTimeString().slice(0, 8); } catch { return '?'; } };

function summarise(e) {
  const evs = (e.events || []).map((x) => {
    const bits = [x.type];
    for (const k of ['result', 'reason', 'ms', 'peak', 'rms', 'bytes', 'stars', 'heard', 'status', 'ctxRate']) if (x[k] !== undefined && x[k] !== '') bits.push(`${k}=${x[k]}`);
    return bits.join(' ');
  }).join(' > ');
  return `${hhmmss(e.time)} ${e.lang} ${e.word} [${e.kind || 'say'}] ${e.path}${e.stars != null ? ' ' + e.stars + '★' : ''} | ${evs}`;
}

async function copyText(text) {
  try {
    if (navigator.clipboard?.writeText) { await navigator.clipboard.writeText(text); return true; }
  } catch { /* fall through */ }
  try {
    const ta = h('textarea', { class: 'sc-ta', readonly: '' });
    ta.value = text;
    document.body.append(ta);
    ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    return ok;
  } catch { return false; }
}

export function speechCheck(body, p, onBack) {
  if (isLocal()) return localSpeechCheck(body, p, onBack);
  const l = S.langs.get(p.lang) || S.vocab.languages[0];
  const standalone = navigator.standalone === true || (window.matchMedia && matchMedia('(display-mode: standalone)').matches);
  const voiceEl = h('span', { id: 'sc-voice' }, 'checking…');
  chosenVoice(l.bcp47).then((v) => { voiceEl.textContent = v ? `${v.name} (${v.lang})` : 'none installed for this language'; });
  const graderEl = h('span', { id: 'sc-grader' }, 'checking…');
  if (isLocal()) graderEl.textContent = 'not part of this version (recordings are played back, never graded)';
  else Promise.resolve(api.health()).then((hl) => {
    graderEl.textContent = hl && hl.grader ? `${hl.grader.ready ? 'ready' : 'still waking up'}${hl.grader.model ? ' (' + hl.grader.model + ')' : ''}` : 'not offered by this server';
  }).catch(() => { graderEl.textContent = 'cannot reach the server'; });

  const words = [...S.vocab.words].sort((a, b) => a.en.localeCompare(b.en));
  const sel = h('select', { class: 'input', id: 'sc-word', 'aria-label': 'Word to test' },
    words.map((w) => h('option', { value: w.id }, `${wordT(w, l).w} (${w.en})`)));
  const result = h('div', { class: 'sc-result', id: 'sc-result' });
  const log = h('div', { class: 'sc-log', id: 'sc-log' });
  const note = h('p', { class: 'sc-note', id: 'sc-copy-note' });

  const drawLog = () => {
    const rows = readDiag().slice(-10).reverse();
    log.replaceChildren(...(rows.length ? rows.map((e) => h('div', { class: 'sc-row' }, summarise(e))) : [h('div', { class: 'sc-row' }, 'Nothing recorded yet.')]));
  };
  drawLog();

  const info = (k, v) => h('div', { class: 'sc-info-row' }, h('b', null, k + ': '), v);
  const line = (id, ...kids) => h('p', { id }, ...kids);

  // Record, play back, grade on the Mac. Recording starts inside this tap.
  const test = () => {
    cancelSpeech();
    const word = S.words.get(sel.value);
    const a = startAttempt({ lang: l.id, wordId: word.id, hasApi: recorderSupported(), kind: 'test' });
    const live = line('sc-live', 'Say the word now…');
    const rec = record({ onLevel: (rms) => { live.style.opacity = String(0.5 + Math.min(rms * 10, 0.5)); } });
    a.ev('record-start');
    result.replaceChildren(live);
    rec.done.then(async (res) => {
      if (res.error) {
        a.ev('permission', { result: res.error, name: res.name });
        a.end(res.error === 'denied' ? 'denied' : 'error');
        result.replaceChildren(line('sc-heard', res.error === 'denied' ? 'Microphone blocked. Allow it: aA → Website Settings → Microphone → Allow.' : `Microphone problem: ${res.error}${res.name ? ' (' + res.name + ')' : ''}`));
        drawLog();
        return;
      }
      a.ev('permission', { result: 'granted' });
      a.ev('recorded', { ms: res.ms, peak: +res.peak.toFixed(3), rms: +res.rms.toFixed(3), reason: res.reason, ctxRate: res.sampleRate, worklet: res.worklet });
      const rows = [line('sc-rec', `Recorded ${(res.ms / 1000).toFixed(1)} s, peak ${res.peak.toFixed(2)}, level ${res.rms.toFixed(3)}, ended: ${res.reason}, audio ${res.sampleRate} Hz${res.worklet ? '' : ' (old-style capture)'}`)];
      if (!res.heardSpeech) {
        a.end('silent');
        result.replaceChildren(...rows, line('sc-heard', 'No speech heard. Check the level above and try again.'));
        drawLog();
        return;
      }
      result.replaceChildren(...rows, line('sc-play', '🔊 Playing it back…'));
      if (isLocal()) {
        a.ev('upload-skipped', { local: true });
        const pbl = await playRecording(res);
        a.ev('playback', pbl);
        a.end('recorded');
        result.replaceChildren(...rows, line('sc-playback', pbl.ok ? 'Playback: your voice played back fine. (Grading is not part of this version.)' : `Playback FAILED (${pbl.tried}${pbl.err ? '; ' + pbl.err : ''}). Check the phone is not on silent.`));
        drawLog();
        return;
      }
      const gradeP = api.grade ? Promise.resolve(api.grade(l.id, word.id, res.wav)).then((g) => ({ g })).catch((e) => ({ e })) : Promise.resolve({ e: new Error('no grader') });
      a.ev('upload', { bytes: res.wav.size });
      const pb = await playRecording(res);
      a.ev('playback', pb);
      const pbLine = line('sc-playback', pb.ok
        ? `Playback: your voice played ${pb.method === 'element' ? 'through the audio player (works with the silent switch)' : 'through Web Audio (may be silent if the phone is on silent)'}, ${pb.outcome === 'ended' ? 'finished normally' : 'no finish signal'}.`
        : `Playback FAILED (${pb.tried}${pb.err ? '; ' + pb.err : ''}). Check the phone is not on silent.`);
      const rows2 = [...rows, pbLine];
      result.replaceChildren(...rows2);
      const o = await gradeP;
      if (o.e) {
        a.ev('grade-error', { status: o.e.status, message: String(o.e.message) });
        a.end('no-grader');
        result.replaceChildren(...rows2, line('sc-heard', `The Mac could not grade it: ${o.e.message}`));
      } else if (o.g.silent || !o.g.stars) {
        a.ev('graded', { stars: 0, silent: true });
        a.end('silent');
        result.replaceChildren(...rows2, line('sc-heard', 'The Mac heard nothing in it.'));
      } else {
        a.ev('graded', { stars: o.g.stars, heard: o.g.heard, ms: o.g.ms });
        a.end('graded', o.g.stars);
        result.replaceChildren(...[...rows2,
          line('sc-heard', 'Heard: ', `"${o.g.heard}"`),
          o.g.heardSounds || o.g.targetSounds ? line('sc-sounds', `Sounds: ${o.g.heardSounds || '-'}   Word: ${o.g.targetSounds || '-'}`) : null,
          line('sc-score', 'Would score: ', stars(o.g.stars, 'sm'), ` (${o.g.stars})`)].filter(Boolean));
      }
      drawLog();
    });
  };

  const copy = async () => {
    const text = readDiag().slice(-10).map((e) => JSON.stringify(e)).join('\n');
    const ok = await copyText(text);
    note.textContent = ok ? 'Copied.' : 'Could not copy. Take a screenshot of the list instead.';
  };

  body.replaceChildren(
    h('h2', { class: 'sheet-title' }, '🎤 Speech check'),
    h('div', { class: 'sc-info' },
      info('Recording', recorderSupported() ? `yes${typeof AudioWorkletNode !== 'undefined' ? ' (worklet)' : ''}` : 'NO (needs Safari/Chrome with microphone)'),
      info('Language', `${l.native} (${l.bcp47})`),
      info('Voice', voiceEl),
      info(isLocal() ? 'Grading' : 'Listening helper', graderEl),
      info('Home-screen app', standalone ? 'yes' : 'no (Safari tab)'),
      info('Secure page', window.isSecureContext ? 'yes' : 'no')),
    h('label', { class: 'lbl' }, 'Word to test', sel),
    h('button', { class: 'btn btn-coral', type: 'button', id: 'sc-test', onclick: test }, '🎤 Test microphone'),
    result,
    h('div', { class: 'lbl' }, 'Last 10 tries'),
    log,
    h('button', { class: 'btn btn-teal', type: 'button', id: 'sc-copy', onclick: copy }, 'Copy'),
    note,
    h('button', { class: 'btn btn-white', type: 'button', id: 'sc-back', onclick: onBack }, '← Back'));
}

// ---- local (phone only) mode: one big test that finds out what this phone can do ----
const PLAN = [
  { mode: 'both', order: 'rec-first', label: 'listening and recording together (listening starts first)' },
  { mode: 'both', order: 'mic-first', label: 'listening and recording together (recording starts first)' },
  { mode: 'recognise-only', order: null, label: 'listening only' },
  { mode: 'record-only', order: null, label: 'recording only' },
];
const DICTATION = 'Turn on Dictation: Settings → General → Keyboard → Enable Dictation, and allow Microphone and Speech Recognition for this site.';
const modeText = (m) => (m.mode === 'both' ? `listen and record together (${m.order === 'mic-first' ? 'recording' : 'listening'} starts first)`
  : m.mode === 'recognise-only' ? 'listen only (stars, no playback of your voice)' : 'record only (your voice is played back, no stars)');
const simpleIds = ['apple', 'cat', 'dog', 'ball', 'cow', 'fish', 'sun', 'duck'];

function localSpeechCheck(body, p, onBack) {
  const l = S.langs.get(p.lang) || S.vocab.languages[0];
  const standalone = navigator.standalone === true || (window.matchMedia && matchMedia('(display-mode: standalone)').matches);
  const word = simpleIds.map((id) => S.words.get(id)).find(Boolean) || S.vocab.words[0];
  const wt = wordT(word, l);
  const stage = h('div', { class: 'sc-stage', id: 'sc-stage' });
  const verdictBox = h('div', { class: 'sc-verdict-box', id: 'sc-verdict-box' });
  const note = h('p', { class: 'sc-note', id: 'sc-copy-note' });
  const info = (k, v, id) => h('div', { class: 'sc-info-row', id }, h('b', null, k + ': '), v);
  const sessionType = () => { try { return navigator.audioSession ? String(navigator.audioSession.type) : 'n/a'; } catch { return 'n/a'; } };
  let report = [];

  const runBtn = () => h('button', { class: 'btn btn-coral sc-run', type: 'button', id: 'sc-run', onclick: run }, '🎤 Run speech test');
  const showIdle = () => {
    verdictBox.replaceChildren();
    stage.replaceChildren(runBtn(),
      h('p', { class: 'sc-note' }, `It asks you to tap and say "${wt.w}" up to four times, trying the ways this phone can listen. Say it clearly each time.`));
  };

  const att = (r) => {
    const ev = (r.L ? r.L.events : []).map((e) => `${e.type}${e.final ? ':final' : ''}${e.text ? '=' + e.text : ''}${e.code ? '=' + e.code : ''}@${e.t}`).join(' ');
    const R = r.R ? (r.R.error ? `error=${r.R.error}` : `ms=${r.R.ms} peak=${r.R.peak.toFixed(3)} rms=${r.R.rms.toFixed(3)} speech=${r.R.heardSpeech} gumMs=${r.R.gumMs} tracks=${JSON.stringify(r.R.tracks || [])}`) : '-';
    return `#${r.n} ${r.cfg.mode}${r.cfg.order ? '/' + r.cfg.order : ''} -> ${r.outcome}${r.playback ? ' playback=' + r.playback : ''}\n   grade: ${r.grade ? `${r.grade.stars} (${r.grade.reason}) heard=${JSON.stringify(r.grade.heard)}` : '-'}\n   recogniser: ${r.L ? `ok=${r.L.ok} error=${r.L.error || '-'} why=${r.L.why} ms=${r.L.ms} alts=${JSON.stringify(r.L.alts)}` : '-'}\n   events: ${ev || '-'}\n   recorder: ${R}`;
  };
  const details = (v) => [
    'Snap & Say speech test',
    `Result: ${v ? v.code : 'not finished'}  ${v ? v.text : ''}`,
    `Mode from now on: ${v ? v.use : '-'}`,
    `UA: ${navigator.userAgent}`,
    `Home-screen app: ${standalone ? 'yes' : 'no'}  Secure: ${window.isSecureContext}  Recognition API: ${listenSupported() ? (window.SpeechRecognition ? 'SpeechRecognition' : 'webkitSpeechRecognition') : 'none'}  Recorder: ${recorderSupported()}  audioSession: ${sessionType()}`,
    `Language: ${l.id} ${l.bcp47}  Word: ${wt.w}`,
    ...report.map(att)].join('\n');

  async function run() {
    report = [];
    verdictBox.replaceChildren();
    note.textContent = '';
    const noLang = langNoRecog(l.bcp47); // this language cannot be recognised here: test recording only, and never touch the phone-wide mode
    const supported = listenSupported() && !noLang;
    const canRec = recorderSupported();
    const queue = PLAN.filter((c) => (supported || c.mode === 'record-only') && (canRec || c.mode === 'recognise-only'));
    let n = 0;
    let finished = null;
    for (const cfg of queue) {
      if (finished) break;
      n++;
      const r = await stepWithRetries(cfg, n, queue.length);
      report.push(r);
      if (r.outcome === 'lang-unsupported') finished = 'C-lang';
      else if (r.outcome === 'dictation') finished = 'C-dictation';
      else if (r.outcome === 'both-ok') finished = cfg.order === 'mic-first' ? 'A2' : 'A1';
      else if (r.outcome === 'words' && cfg.mode === 'recognise-only') finished = 'B';
    }
    conclude(finished, supported, noLang);
  }

  // Up to three taps per way of listening: if the phone heard something else than the prompted word, say so and let them retry.
  async function stepWithRetries(cfg, n, total) {
    let note = '';
    let r = null;
    for (let tries = 1; tries <= 3; tries++) {
      r = await step(cfg, n, total, note);
      if (r.outcome !== 'wrong-word') return r;
      note = `It heard "${r.heardWrong}" instead of "${wt.w}" — try again clearly.`;
      if (tries === 3) r.outcome = 'nothing'; // never said the word: counts as nothing usable
    }
    return r;
  }

  // One attempt: the child taps, we start the turn synchronously inside that tap.
  function step(cfg, n, total, note = '') {
    return new Promise((resolve) => {
      const go = () => {
        cancelSpeech();
        const a = startAttempt({ lang: l.id, wordId: word.id, hasApi: recorderSupported() || listenSupported(), kind: 'test' });
        a.set({ mode: cfg.mode, order: cfg.order });
        const ring = h('span', { class: 'lvl-ring' });
        let lvl = 0;
        const turn = startTurn({
          mode: cfg.mode, order: cfg.order || 'rec-first', lang: l.bcp47,
          onLevel: (rms) => { lvl = Math.max(rms * 7, lvl * 0.7); ring.style.setProperty('--lvl', (1 + Math.min(lvl, 0.7)).toFixed(2)); },
          onEvent: (e) => { const { t, type, ...rest } = e; a.ev('rec-' + type, { at: t, ...rest }); },
        });
        stage.replaceChildren(
          h('button', { class: 'micbtn listening', type: 'button', id: 'sc-listening', 'aria-label': 'Tap to stop', onclick: () => turn.stop() }, ring, '🎤'),
          h('p', { class: 'sc-prompt' }, `Say: ${wt.w}`),
          h('p', { class: 'sc-note' }, 'Listening… tap the button when you are done.'));
        turn.done.then(async (t) => {
          const { L, R } = t;
          const heardAny = !!(L && L.ok);
          // "Stars: yes" needs the prompted word, graded 2 or more: something else coming back does not prove it works.
          await loadReadings(l.id).catch(() => false);
          const grade = heardAny ? gradeSpeech({ final: L.final, last: L.last }, wt, l.id) : null;
          const words = heardAny && grade.stars >= 2;
          const rHeard = !!(R && !R.error && R.heardSpeech);
          let outcome;
          if (L && !heardAny && langUnsupportedError(L.error)) { markLangNoRecog(l.bcp47); outcome = 'lang-unsupported'; } else if (L && !heardAny && setupError(L.error)) outcome = 'dictation';
          else if (heardAny && !words) outcome = 'wrong-word';
          else if (cfg.mode === 'both') outcome = words && rHeard ? 'both-ok' : words ? 'words-no-recording' : rHeard ? 'recording-no-words' : 'nothing';
          else if (cfg.mode === 'recognise-only') outcome = words ? 'words' : 'nothing';
          else outcome = rHeard ? 'recorded' : 'nothing';
          const r = { n, cfg, L, R, outcome, playback: null, grade, heardWrong: grade ? grade.heard : '' };
          if (R && !R.error) a.ev('recorded', { ms: R.ms, peak: +R.peak.toFixed(3), rms: +R.rms.toFixed(3), heard: R.heardSpeech });
          a.set({ outcome, grade: grade ? { stars: grade.stars, reason: grade.reason, heard: grade.heard } : null, recogniser: L ? { ok: L.ok, error: L.error || null, why: L.why, ms: L.ms, alts: L.alts } : null });
          // Play the recording when there is one, so the grown-up hears whether it works.
          if ((outcome === 'both-ok' || outcome === 'recorded') && R.wav) {
            reviveAudio();
            stage.replaceChildren(h('p', { class: 'sc-prompt' }, '🔊 Playing your voice back…'));
            const pb = await playRecording(R);
            a.ev('playback', pb);
            r.playback = pb.ok ? pb.method : 'failed';
          }
          a.end(outcome, null);
          resolve(r);
        });
      };
      stage.replaceChildren(...[
        note ? h('p', { class: 'sc-verdict sc-wrong', id: 'sc-wrong' }, note) : null,
        h('p', { class: 'sc-note' }, `Step ${n} of up to ${total}: ${cfg.label}`),
        h('button', { class: 'btn btn-coral sc-step', type: 'button', id: 'sc-step', onclick: go }, `🎤 ${note ? 'Try again: ' : 'Tap and say: '}${wt.w}`)].filter(Boolean));
    });
  }

  function conclude(code, supported, noLang = false) {
    reviveAudio();
    const last = (o) => report.find((r) => r.outcome === o);
    const played = report.some((r) => r.playback && r.playback !== 'failed');
    const playFailed = report.some((r) => r.playback === 'failed');
    const heardAny = report.some((r) => r.outcome !== 'nothing');
    let v;
    if (code === 'C-lang' || noLang) v = { code: 'C-lang', text: `Stars: no — this phone cannot listen for ${l.name} (Apple devices have no ${l.name} listening; Chrome on Android does) · Hear your own voice: ${played ? 'yes' : 'no'}`, use: `record only for ${l.name}; other languages are unchanged`, keep: 'none' };
    else if (code === 'C-dictation') v = { code, text: 'Stars: no — turn on Dictation', use: 'listening is off for now (play back only); this phone is re-tested next time', detail: DICTATION, keep: 'forget' };
    else if (code === 'A1' || code === 'A2') {
      const order = code === 'A2' ? 'mic-first' : 'rec-first';
      v = { code, text: playFailed && !played ? 'Stars: yes · Hear your own voice: no (playback failed — check the phone is not on silent)' : 'Stars: yes · Hear your own voice: yes', use: modeText({ mode: 'both', order }), keep: { mode: 'both', order } };
    } else if (code === 'B') {
      v = { code, text: "Stars: yes · Hear your own voice: no (this phone can't listen and record at once)", use: modeText({ mode: 'recognise-only' }), keep: { mode: 'recognise-only' } };
    } else if (!supported) {
      v = { code: 'C-noapi', text: `Stars: no — this browser has no speech recognition (needs Safari on iPhone/iPad or Chrome on Android) · Hear your own voice: ${played ? 'yes' : 'no'}`, use: modeText({ mode: 'record-only' }), keep: 'forget' };
    } else if (last('recorded')) {
      v = { code: 'C-nowords', text: `Stars: no — this phone's speech recognition returned no words · Hear your own voice: ${played ? 'yes' : 'no'}`, use: modeText({ mode: 'record-only' }) + ' (tested again in a week)', keep: { mode: 'record-only', days: 7 } };
    } else {
      v = { code: heardAny ? 'D-mixed' : 'D-silent', text: 'Nothing was heard. Check the microphone is allowed for this site, say the word loudly, and run the test again.', use: 'unchanged (tested again next time)', keep: 'none' };
    }
    if (v.keep && v.keep.mode) rememberMode(v.keep.mode, v.keep.order || null, { days: v.keep.days || 0 });
    else if (v.keep === 'forget') forgetMode();
    verdictBox.replaceChildren(...[
      h('p', { class: 'sc-verdict', id: 'sc-verdict' }, v.text),
      h('p', { class: 'sc-code', id: 'sc-code' }, 'Result code: ', h('b', null, v.code)),
      v.detail ? h('p', { class: 'sc-note', id: 'sc-detail' }, v.detail) : null,
      h('p', { class: 'sc-note', id: 'sc-mode' }, 'From now on this phone will: ', h('b', null, v.use))].filter(Boolean));
    stage.replaceChildren(runBtn());
    verdict = v;
    drawLog();
    refreshSaved();
  }
  let verdict = null;

  const log = h('div', { class: 'sc-log', id: 'sc-log' });
  const drawLog = () => {
    log.replaceChildren(...report.map((r) => h('div', { class: 'sc-row' }, att(r))));
  };

  const copy = async () => {
    const ok = await copyText(details(verdict));
    note.textContent = ok ? 'Copied.' : 'Could not copy. Take a screenshot of this page instead.';
  };
  const forget = () => {
    forgetMode();
    forgetLangNoRecog();
    report = [];
    verdict = null;
    log.replaceChildren();
    note.textContent = 'Forgotten. Tap "Run speech test" to test this phone again.';
    savedEl.textContent = 'nothing yet';
    showIdle();
  };
  const savedEl = h('span', { id: 'sc-saved' }, (() => { const m = readMode(); return m ? modeText(m) : 'nothing yet'; })());
  const refreshSaved = () => { const m = readMode(); savedEl.textContent = m ? modeText(m) : 'nothing yet'; };

  body.replaceChildren(
    h('h2', { class: 'sheet-title' }, '🎤 Speech check'),
    h('div', { class: 'sc-info' },
      info('Language', `${l.native} (${l.bcp47})`),
      info('Speech recognition', listenSupported() ? 'available' : 'NOT available in this browser', 'sc-api'),
      info('Recording', recorderSupported() ? 'yes' : 'NO (needs Safari/Chrome with microphone)'),
      info('Home-screen app', standalone ? 'yes (recognition may not work here; test in a Safari tab too)' : 'no (Safari tab)'),
      info('Remembered mode', savedEl)),
    stage,
    verdictBox,
    h('button', { class: 'btn btn-teal', type: 'button', id: 'sc-copy', onclick: copy }, 'Copy details'),
    note,
    h('button', { class: 'btn btn-white', type: 'button', id: 'sc-forget', onclick: forget }, 'Forget and test again'),
    h('div', { class: 'lbl' }, 'What happened'),
    log,
    h('button', { class: 'btn btn-white', type: 'button', id: 'sc-back', onclick: onBack }, '← Back'));
  showIdle();
}
