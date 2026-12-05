// Grown-ups "Speech check": shows what this phone's speech recognition does, so grading problems can be diagnosed.
import { api, isLocal } from './api.js';
import { h, stars } from './ui.js';
import { S, wordT } from './state.js';
import { chosenVoice, cancelSpeech } from './speech.js';
import { record, playRecording, recorderSupported } from './recorder.js';
import { startAttempt, readDiag } from './diag.js';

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
