// Scavenger-hunt quests.
import { api } from './api.js';
import { h, sticker, stars, celebrate } from './ui.js';
import { go, render } from './router.js';
import { S, ensureProfile, lang, wordT, colourT, showEn, phrase, say, saveFind, reportStorage } from './state.js';
import { cancelSpeech, speak } from './speech.js';
import { buildRun, evaluate, RUN_LENGTH } from './quests.js';

const dots = (R) => h('div', { class: 'qdots', 'aria-hidden': 'true' },
  R.list.map((_, i) => h('i', { class: i < R.i ? 'done' : i === R.i ? 'cur' : '' })));

function startRun(place) {
  const list = buildRun(S.vocab, S.profile.finds, place);
  // Test hook: ?questTarget=<wordId> makes the first quest of every run that word.
  const forced = new URLSearchParams(location.search).get('questTarget');
  if (forced && S.words.has(forced)) list[0] = { type: 'word', target: forced };
  S.run = { place, list, i: 0, tries: 0, earned: 0, passed: 0, hint: false, view: 'quest', spoken: -1, last: null };
}

// Called from the snap screen once the server has answered.
export async function handleQuestSnap(recog, cap) {
  const R = S.run;
  const q = R.list[R.i];
  R.tries++;
  R.last = { recog, url: cap.url };
  if (!evaluate(q, recog)) { R.view = 'miss'; R.spoken = -1; return; }
  R.view = 'pass';
  R.earned += R.tries === 1 ? 3 : 2;
  R.passed++;
  const top = (recog.guesses || []).find((g) => S.words.has(g.id));
  if (q.type === 'word') saveFind(q.target, cap.blob);
  else if (recog.confident && top) saveFind(top.id, cap.blob);
  api.saveQuest(S.profile.id, { type: q.type, target: q.target, ok: true }).catch(reportStorage);
}

function next() {
  const R = S.run;
  R.i++;
  R.tries = 0;
  R.hint = false;
  R.last = null;
  R.view = R.i >= R.list.length ? 'summary' : 'quest';
  render();
}

export async function questsScreen(el) {
  if (!(await ensureProfile())) { go('who', null, true); return; }
  cancelSpeech();
  S.snapCtx = { mode: 'free' };
  const R = S.run;
  let dead = false;
  const back = h('button', { class: 'iconbtn', type: 'button', id: 'quest-back', 'aria-label': 'Home', onclick: () => go('home', null, true) }, '🏠');

  if (!R) {
    const place = (id, emoji, label, cls) => h('button', {
      class: 'btn btn-tall-xl ' + cls, type: 'button', id: 'place-' + id,
      onclick: () => { startRun(id); render(); },
    }, h('span', { class: 'bi xl' }, emoji), label);
    el.replaceChildren(
      h('div', { class: 'topbar' }, back),
      h('h1', { class: 'title' }, 'Inside or outside?'),
      h('div', { class: 'place-col' }, place('indoor', '🏠', 'Inside', 'btn-sun'), place('outdoor', '🌳', 'Outside', 'btn-teal')));
    return;
  }

  const q = R.list[R.i];
  const word = q && q.type === 'word' ? S.words.get(q.target) : null;
  const colour = q && q.type === 'colour' ? S.colours.get(q.target) : null;
  const speakPrompt = () => (word ? say('find', { word }) : say('findColour', { colour }));

  if (R.view === 'quest') {
    const t = word ? wordT(word) : colourT(colour);
    const hint = h('div', { class: 'hint-box' });
    const drawHint = () => {
      hint.replaceChildren(...(R.hint
        ? (word
          ? [h('div', { class: 'big-emoji' }, word.emoji), showEn(word) && h('div', { class: 'en' }, word.en)]
          : [h('i', { class: 'swatch', style: `background:${colour.hex}` }), showEn(colour) && h('div', { class: 'en' }, colour.en)])
        : [h('button', { class: 'btn btn-sun', type: 'button', id: 'btn-hint', onclick: () => { R.hint = true; drawHint(); } }, '💡 Show me')]));
    };
    drawHint();
    el.replaceChildren(
      h('div', { class: 'topbar' }, back, dots(R)),
      h('div', { class: 'card quest-card', 'data-type': q.type, 'data-target': q.target },
        h('div', { class: 'quest-kind' }, word ? 'Find it!' : 'Find something…'),
        h('button', { class: 'wordbtn', type: 'button', id: 'quest-word', onclick: speakPrompt, 'aria-label': 'Hear again' },
          h('span', { class: 'word' }, t.w), t.r && h('span', { class: 'rom' }, t.r), h('span', { class: 'spk' }, '🔊')),
        hint),
      h('div', { class: 'actions' },
        h('button', { class: 'btn btn-coral btn-big', type: 'button', id: 'btn-quest-snap', onclick: () => { S.snapCtx = { mode: 'quest' }; go('snap'); } }, '📸 Snap it!'),
        h('button', { class: 'link', type: 'button', id: 'btn-skip', onclick: skip }, 'skip ⏭')));
    if (R.spoken !== R.i) { R.spoken = R.i; speakPrompt(); }
  } else if (R.view === 'pass') {
    const shown = word || null;
    const last = R.i === R.list.length - 1;
    el.replaceChildren(
      h('div', { class: 'topbar' }, back, dots(R)),
      h('div', { class: 'card quest-card pass' },
        h('div', { class: 'quest-kind' }, 'You found it!'),
        sticker({ photo: R.last.url, emoji: shown ? shown.emoji : '📸', id: q.target, cls: 'sticker-md pop-in' }),
        h('div', { class: 'word' }, wordT(word || colour).w),
        wordT(word || colour).r && h('div', { class: 'rom' }, wordT(word || colour).r),
        !word && h('i', { class: 'swatch sm', style: `background:${colour.hex}` }),
        stars(R.tries === 1 ? 3 : 2, 'lg')),
      h('div', { class: 'actions' },
        h('button', { class: 'btn btn-coral btn-big', type: 'button', id: 'btn-next-quest', onclick: next }, last ? '⭐ My stars' : 'Next ▶')));
    if (R.spoken !== 'p' + R.i) {
      R.spoken = 'p' + R.i;
      celebrate({ title: phrase('praise').text, emoji: '🎉', ms: 1400 }).then(() => { if (!dead && word) say('itIs', { word }); });
    }
  } else if (R.view === 'miss') {
    const sawW = (R.last.recog.guesses || []).map((g) => S.words.get(g.id)).find(Boolean);
    const sawC = !word && (R.last.recog.colours || []).map((c) => S.colours.get(c.id)).find(Boolean);
    el.replaceChildren(
      h('div', { class: 'topbar' }, back, dots(R)),
      h('div', { class: 'card quest-card miss' },
        h('div', { class: 'big-emoji wobble' }, '🧐'),
        h('div', { class: 'saw', id: 'saw' },
          word && sawW ? ['I see a ', h('b', null, sawW.emoji + ' ' + sawW.en)] : null,
          sawC ? ['I see mostly ', h('i', { class: 'dot lg', style: `background:${sawC.hex}` }), h('b', null, ' ' + sawC.en)] : null),
        h('p', { class: 'sheet-p' }, 'Let’s look again!')),
      h('div', { class: 'actions' },
        h('button', { class: 'btn btn-coral btn-big', type: 'button', id: 'btn-quest-retry', onclick: () => { S.snapCtx = { mode: 'quest' }; go('snap'); } }, '📸 Try again'),
        h('button', { class: 'btn btn-white', type: 'button', id: 'btn-skip', onclick: skip }, 'Skip ⏭')));
    if (R.spoken !== 'm' + R.i + ':' + R.tries) { R.spoken = 'm' + R.i + ':' + R.tries; say('tryAgain'); }
  } else {
    const place = R.place;
    el.replaceChildren(
      h('div', { class: 'topbar' }, back),
      h('div', { class: 'card quest-card summary' },
        h('div', { class: 'big-emoji pop-in' }, '🏆'),
        h('h1', { class: 'title' }, 'Quest complete!'),
        h('div', { class: 'sum-stars', id: 'sum-stars' }, `⭐ ${R.earned}`),
        h('div', { class: 'sum-sub' }, `${R.passed} of ${RUN_LENGTH} found`)),
      h('div', { class: 'actions' },
        h('button', { class: 'btn btn-coral btn-big', type: 'button', id: 'btn-play-again', onclick: () => { startRun(place); render(); } }, '🔁 Play again'),
        h('button', { class: 'btn btn-white', type: 'button', onclick: () => go('home', null, true) }, '🏠 Home')));
    if (R.spoken !== 's') { R.spoken = 's'; speak(phrase('praise').text, lang().bcp47); }
  }
  return () => { dead = true; };

  function skip() {
    api.saveQuest(S.profile.id, { type: q.type, target: q.target, ok: false }).catch(reportStorage);
    next();
  }
}
