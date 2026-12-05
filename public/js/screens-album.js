// Sticker album.
import { h, sticker, stars, openModal } from './ui.js';
import { isLocal } from './api.js';
import { go } from './router.js';
import { S, ensureProfile, lang, wordT, showEn, sayWord } from './state.js';
import { cancelSpeech } from './speech.js';

export async function albumScreen(el) {
  const p = await ensureProfile(true);
  if (!p) { go('who', null, true); return; }
  const l = lang();
  const words = S.vocab.words;
  const total = words.length;
  const found = words.filter((w) => p.finds[w.id]).length;
  const cats = S.vocab.categories && S.vocab.categories.length ? S.vocab.categories : [{ id: '', en: 'Stickers', emoji: '⭐' }];

  const card = (w) => {
    const f = p.finds[w.id];
    if (!f) {
      return h('div', { class: 'acard unfound', 'data-id': w.id, 'aria-label': 'Not found yet' }, h('span', { class: 'q' }, '?'));
    }
    const n = (f.stars && f.stars[l.id]) || 0;
    return h('button', { class: 'acard found', type: 'button', 'data-id': w.id, onclick: () => openSticker(w) },
      sticker({ photo: f.photo, emoji: w.emoji, id: w.id, cls: 'sticker-grid' }),
      (n > 0 || !isLocal()) && h('span', { class: 'acard-stars' }, stars(n, 'xs')));
  };

  function openSticker(w) {
    const f = p.finds[w.id];
    const t = wordT(w);
    const n = (f.stars && f.stars[l.id]) || 0;
    const body = h('div', { class: 'card sheet enlarged' },
      h('button', { class: 'iconbtn x', type: 'button', 'aria-label': 'Close', id: 'enl-close', onclick: () => m.close() }, '✕'),
      sticker({ photo: f.photo, emoji: w.emoji, id: w.id, cls: 'sticker-lg pop-in' }),
      h('button', { class: 'wordbtn', type: 'button', onclick: () => sayWord(w), 'aria-label': 'Hear the word' },
        h('span', { class: 'word' }, w.emoji + ' ' + t.w), t.r && h('span', { class: 'rom' }, t.r)),
      showEn(w) && h('div', { class: 'en' }, w.en),
      (n > 0 || !isLocal()) && stars(n, 'lg'),
      h('button', { class: 'btn btn-coral btn-big', type: 'button', id: 'btn-say', onclick: () => { m.close(); go('say', w.id); } }, '🎤 Say it!'));
    const m = openModal(body, { onClose: cancelSpeech });
    sayWord(w);
  }

  const sections = cats.map((c) => {
    const ws = words.filter((w) => (c.id ? w.category === c.id : true));
    if (!ws.length) return null;
    const have = ws.filter((w) => p.finds[w.id]);
    const missing = ws.filter((w) => !p.finds[w.id]);
    const shown = missing.slice(0, 3);
    const more = missing.length - shown.length;
    return { have: have.length, el: h('section', { class: 'album-cat', 'data-cat': c.id },
      h('h2', { class: 'cat-h' }, `${c.emoji} ${c.en}`, h('span', { class: 'cat-n' }, `${have.length} of ${ws.length}`)),
      h('div', { class: 'grid3' }, [...have, ...shown].map(card)),
      more > 0 && h('div', { class: 'more', 'data-more': String(more) }, `+${more} more to find`)) };
  }).filter(Boolean);
  sections.sort((a, b) => (b.have > 0) - (a.have > 0));
  sections.forEach((s, i) => { sections[i] = s.el; });

  el.replaceChildren(
    h('div', { class: 'topbar' },
      h('button', { class: 'iconbtn', type: 'button', id: 'album-back', 'aria-label': 'Back', onclick: () => go('home', null, true) }, '←'),
      h('span', { class: 'chip chip-wide', id: 'album-total' }, `${found} of ${total} stickers`)),
    h('div', { class: 'progress', 'aria-hidden': 'true' }, h('i', { style: `width:${total ? Math.round((found / total) * 100) : 0}%` })),
    found === 0
      ? h('div', { class: 'card quest-card', id: 'album-empty' },
        h('div', { class: 'big-emoji wobble' }, '📒'),
        h('h2', { class: 'title' }, 'No stickers yet!'),
        h('p', { class: 'sheet-p' }, 'Snap a photo of something to get your first one.'),
        h('button', { class: 'btn btn-coral btn-big', type: 'button', id: 'album-snap', onclick: () => go('snap') }, '📸 SNAP!'))
      : h('div', { class: 'album' }, sections));
}
