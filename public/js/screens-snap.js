// Snap (camera) screen and the result / picker flow.
import { api, isLocal } from './api.js';
import { modelStatus, subscribe } from './model-status.js';
import { drawModelStatus } from './modelbar.js';
import { h, sticker, celebrate, errorCard } from './ui.js';
import { go, render } from './router.js';
import { S, ensureProfile, cachedProfile, lang, wordT, showEn, say, sayWord, saveFind } from './state.js';
import { startCamera, stopCamera, capture, grab, encode, fileToImage } from './camera.js';
import { cancelSpeech } from './speech.js';
import { handleQuestSnap } from './screens-quests.js';

const homeBtn = () => h('button', { class: 'iconbtn', type: 'button', id: 'btn-home', 'aria-label': 'Home', onclick: () => go('home', null, true) }, '🏠');

// ---- Snap ----
export async function snapScreen(el) {
  // Do not wait for a find that is still being saved (leaving the reveal): the camera screen needs nothing from it.
  if (!cachedProfile() && !(await ensureProfile())) { go('who', null, true); return; }
  cancelSpeech();
  const ctx = S.snapCtx || { mode: 'free' };
  let dead = false;
  let frozen = false;
  const video = h('video', { class: 'viewfinder', playsinline: '', autoplay: '' });
  video.muted = true;
  const stage = h('div', { class: 'snap-stage' }, video);
  const shutter = h('button', { class: 'shutter', type: 'button', id: 'btn-shutter', 'aria-label': 'Take photo', disabled: true }, h('span'));
  const file = h('input', { type: 'file', accept: 'image/*', capture: 'environment', class: 'file-in', id: 'file-in' });
  const target = ctx.mode === 'quest' && S.run ? questChip() : null;
  const bar = h('div', { class: 'snap-top' }, h('button', {
    class: 'iconbtn', type: 'button', id: 'btn-close', 'aria-label': 'Close',
    onclick: () => (ctx.mode === 'quest' ? go('quests', null, true) : go('home', null, true)),
  }, '✕'), target);
  const fallback = h('div', { class: 'card snap-fallback hidden' },
    h('div', { class: 'big-emoji' }, '📷'),
    h('label', { class: 'btn btn-coral btn-big' }, 'Take a photo', file));
  el.replaceChildren(stage, bar, fallback, h('div', { class: 'snap-bottom' }, shutter));

  // Local mode: the picture brain may still be downloading. Show a clear "almost ready" panel and hold the shutter until it is.
  let cameraOn = false;
  const modelReady = () => !isLocal() || modelStatus().state === 'ready';
  const syncShutter = () => { shutter.disabled = !(cameraOn && modelReady()); file.disabled = !modelReady(); };
  let unsubModel = null;
  if (isLocal() && !modelReady()) {
    const box = h('div', { class: 'card errcard modelbar-snap', id: 'snap-wait' });
    const wrap = h('div', { class: 'overlay-inline', id: 'snap-wait-wrap' }, box,
      h('button', { class: 'btn btn-white', type: 'button', id: 'snap-wait-home', style: 'margin-top:14px', onclick: () => (ctx.mode === 'quest' ? go('quests', null, true) : go('home', null, true)) }, '🏠 Home'));
    wrap.style.zIndex = '5';
    el.append(wrap);
    unsubModel = subscribe((s) => {
      if (s.state === 'ready') { wrap.remove(); syncShutter(); if (unsubModel) { unsubModel(); unsubModel = null; } return; }
      drawModelStatus(box, s, { almost: true });
      syncShutter();
    });
  }

  const showFallback = () => { fallback.classList.remove('hidden'); video.classList.add('hidden'); shutter.classList.add('hidden'); };

  const start = async () => {
    if (dead || frozen) return;
    try {
      await startCamera(video);
      if (dead) return;
      fallback.classList.add('hidden');
      video.classList.remove('hidden');
      shutter.classList.remove('hidden');
      cameraOn = true;
      syncShutter();
    } catch (e) {
      if (e.message !== 'cancelled' && !dead) showFallback();
    }
  };

  // Rotating the iPad: the preview is object-fit: cover so it always fills the new shape; Safari can pause a video across the resize.
  const onResize = () => { if (cameraOn && !frozen && video.paused) video.play().catch(() => {}); };
  window.addEventListener('resize', onResize);
  window.addEventListener('orientationchange', onResize);
  const onVis = () => {
    if (document.hidden) { stopCamera(); cameraOn = false; shutter.disabled = true; } else if (!frozen) start();
  };
  document.addEventListener('visibilitychange', onVis);
  window.addEventListener('pagehide', stopCamera);

  // src is a grabbed canvas (shutter: shown at once, encoded behind it) or an encoded { blob, url } (retry, file picker).
  async function submit(src) {
    frozen = true;
    stopCamera();
    shutter.disabled = true;
    const isCanvas = src instanceof HTMLCanvasElement;
    const think = h('div', { class: 'thinking' },
      h('div', { class: 'think-photo', style: 'transform:rotate(-3deg)' }, isCanvas ? src : h('img', { src: src.url, alt: '' })),
      h('div', { class: 'think-dots' }, h('i'), h('i'), h('i')),
      h('div', { class: 'think-lens' }, '🔍'));
    el.append(think);
    let cap = src;
    if (isCanvas) {
      try { cap = await encode(src); } catch { if (!dead) { think.remove(); frozen = false; start(); } return; }
      if (dead) return;
    }
    let recog;
    try {
      recog = await api.recognise(cap.blob);
    } catch (e) {
      if (dead) return;
      think.remove();
      showErr(e, cap);
      return;
    }
    if (dead) return;
    if (ctx.mode === 'quest' && S.run) {
      await handleQuestSnap(recog, cap);
      go('quests', null, true);
    } else {
      S.result = { recog, blob: cap.blob, url: cap.url, view: 'init', wordId: null };
      go('result');
    }
  }

  function showErr(e, cap) {
    const box = h('div');
    errorCard(box, e, () => { box.remove(); submitAgain(cap); }, () => go('home', null, true));
    box.querySelector('.errcard').append(h('button', { class: 'btn btn-white', type: 'button', onclick: () => { frozen = false; render(); } }, '📸 Retake'));
    el.append(h('div', { class: 'overlay-inline' }, box.firstChild));
  }
  const submitAgain = (cap) => {
    el.querySelector('.overlay-inline')?.remove();
    submit(cap);
  };

  shutter.addEventListener('click', () => {
    if (frozen || !video.videoWidth) return;
    let frame;
    try { frame = grab(video); } catch { return; } // frame not ready; let them tap again
    submit(frame); // sets `frozen` and shows the frozen frame before returning: a second tap cannot take a second photo
  });
  file.addEventListener('change', async () => {
    const f = file.files && file.files[0];
    if (!f) return;
    try { submit(await capture(await fileToImage(f))); } catch (e) { showErr(e, null); }
  });

  start();
  return () => {
    dead = true;
    stopCamera();
    if (unsubModel) unsubModel();
    document.removeEventListener('visibilitychange', onVis);
    window.removeEventListener('pagehide', stopCamera);
    window.removeEventListener('resize', onResize);
    window.removeEventListener('orientationchange', onResize);
  };
}

function questChip() {
  const q = S.run.list[S.run.i];
  if (!q) return null;
  if (q.type === 'word') {
    const w = S.words.get(q.target);
    return h('div', { class: 'quest-chip card' }, '🔎 ', w ? wordT(w).w : '');
  }
  const c = S.colours.get(q.target);
  return h('div', { class: 'quest-chip card' }, h('i', { class: 'dot', style: `background:${c ? c.hex : '#ccc'}` }), ' ', c ? (c.t?.[lang().id]?.w || c.en) : '');
}

// ---- Result ----
export async function resultScreen(el) {
  const R = S.result;
  if (!R) { go('home', null, true); return; }
  if (!(await ensureProfile())) { go('who', null, true); return; }
  let dead = false;

  const guesses = (R.recog.guesses || []).filter((g) => S.words.has(g.id));

  // Save a confirmed-by-leaving find at most once (keepalive when the page is going away).
  function flush(keepalive = false) {
    if (!R.pendingSave) return;
    R.pendingSave = false;
    S.pendingFind = saveFind(R.wordId, R.blob, keepalive);
  }
  const onHide = () => { if (document.visibilityState === 'hidden') flush(true); };
  const onPageHide = () => flush(true);
  document.addEventListener('visibilitychange', onHide);
  window.addEventListener('pagehide', onPageHide);

  // deferSave: a confident guess is only saved once the child moves on without saying "not right?".
  async function choose(id, deferSave = false) {
    R.wordId = id;
    R.view = 'reveal';
    R.isNew = !S.profile.finds[id];
    R.pendingSave = deferSave;
    draw();
    if (!deferSave) S.pendingFind = saveFind(id, R.blob);
    if (R.isNew) await celebrate({ title: 'New sticker!', emoji: S.words.get(id).emoji });
    if (!dead && R.view === 'reveal' && R.wordId === id) speakIt();
  }

  function speakIt(rate) {
    const w = S.words.get(R.wordId);
    if (!w) return Promise.resolve();
    return rate ? sayWord(w, { rate }) : say('itIs', { word: w });
  }

  function draw() {
    if (dead) return;
    el.classList.toggle('is-reveal', R.view === 'reveal'); // CSS hook: the reveal is a two-pane layout on landscape tablets
    if (R.view === 'reveal') el.replaceChildren(...revealView());
    else if (R.view === 'picker') el.replaceChildren(...pickerView());
    else el.replaceChildren(...unsureView());
  }

  function revealView() {
    const w = S.words.get(R.wordId);
    const t = wordT(w);
    const photo = R.url;
    return [
      h('div', { class: 'topbar' }, homeBtn()),
      // .reveal-body only exists so a landscape tablet can lay the photo and the word/buttons out as two panes; on phones and tablet portrait it is display: contents.
      h('div', { class: 'reveal-body' }, h('div', { class: 'reveal' },
        h('div', { class: 'sticker-wrap' },
          sticker({ photo, emoji: w.emoji, id: w.id, cls: 'sticker-xl pop-in' }),
          h('span', { class: 'emoji-badge' }, w.emoji)),
        h('button', { class: 'wordbtn', type: 'button', id: 'word', onclick: () => speakIt(), 'aria-label': 'Hear the word' },
          h('span', { class: 'word' }, t.w),
          t.r && h('span', { class: 'rom' }, t.r)),
        showEn(w) && h('div', { class: 'en' }, w.en)),
      h('div', { class: 'actions' },
        h('div', { class: 'row2' },
          h('button', { class: 'btn btn-white', type: 'button', id: 'btn-hear', onclick: () => speakIt() }, '🔊 Hear'),
          h('button', { class: 'btn btn-white', type: 'button', id: 'btn-slow', onclick: () => speakIt(0.6) }, '🐢 Slow')),
        h('button', { class: 'btn btn-coral btn-big', type: 'button', id: 'btn-say', onclick: () => go('say', w.id) }, '🎤 Say it!'),
        h('button', { class: 'btn btn-teal', type: 'button', id: 'btn-next', onclick: () => { S.snapCtx = { mode: 'free' }; go('snap', null, true); } }, '📸 Next snap'),
        h('button', { class: 'link', type: 'button', id: 'btn-notright', onclick: () => { R.pendingSave = false; R.wordId = null; R.view = 'picker'; cancelSpeech(); draw(); } }, 'not right?'))),
    ];
  }

  function unsureView() {
    const top3 = guesses.slice(0, 3).map((g) => S.words.get(g.id));
    return [
      h('div', { class: 'topbar' }, homeBtn()),
      h('h1', { class: 'title' }, 'Is it one of these?'),
      h('div', { class: 'mini-photo' }, sticker({ photo: R.url, id: 'mini', cls: 'sticker-sm' })),
      h('div', { class: 'grid3 guess-grid' }, top3.map((w) =>
        h('button', { class: 'card tile guess', type: 'button', 'data-id': w.id, onclick: () => choose(w.id) },
          h('span', { class: 'gem' }, w.emoji), h('span', { class: 'gen' }, w.en)))),
      h('div', { class: 'actions' },
        h('button', { class: 'btn btn-sun', type: 'button', id: 'btn-else', onclick: () => { R.view = 'picker'; draw(); } }, '🔎 Something else'),
        h('button', { class: 'btn btn-teal', type: 'button', id: 'btn-retry', onclick: () => { S.snapCtx = { mode: 'free' }; go('snap', null, true); } }, '📸 Try again')),
    ];
  }

  function pickerView() {
    const list = h('div', { class: 'picker-list' });
    const input = h('input', { class: 'input', type: 'search', placeholder: 'Search', 'aria-label': 'Search', id: 'pick-search', autocomplete: 'off' });
    const fill = () => {
      const q = input.value.trim().toLowerCase();
      const cats = S.vocab.categories && S.vocab.categories.length ? S.vocab.categories : [{ id: '', en: 'Everything', emoji: '✨' }];
      list.replaceChildren(...cats.map((c) => {
        const ws = S.vocab.words.filter((w) => (c.id ? w.category === c.id : true) &&
          (!q || w.en.toLowerCase().includes(q) || wordT(w).w.toLowerCase().includes(q)));
        if (!ws.length) return null;
        return h('section', { class: 'pick-cat' },
          h('h2', { class: 'cat-h' }, `${c.emoji} ${c.en}`),
          h('div', { class: 'grid3' }, ws.map((w) =>
            h('button', { class: 'card tile pick', type: 'button', 'data-id': w.id, onclick: () => choose(w.id) },
              h('span', { class: 'gem sm' }, w.emoji), h('span', { class: 'gen sm' }, w.en)))));
      }));
    };
    input.addEventListener('input', fill);
    fill();
    return [
      h('div', { class: 'topbar' },
        h('button', { class: 'iconbtn', type: 'button', 'aria-label': 'Back', id: 'pick-back', onclick: () => { R.view = 'unsure'; draw(); } }, '←'),
        input),
      list,
    ];
  }

  if (R.view === 'init') {
    const top = guesses[0];
    if (R.recog.confident && top) { choose(top.id, true); } else { R.view = 'unsure'; draw(); }
  } else draw();

  return () => {
    dead = true;
    flush();
    document.removeEventListener('visibilitychange', onHide);
    window.removeEventListener('pagehide', onPageHide);
    cancelSpeech();
  };
}
