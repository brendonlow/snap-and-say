// Who's playing, add profile, grown-ups sheet, home.
import { api, isLocal } from './api.js';
import { h, openModal, notice, shuffle } from './ui.js';
import { go, back } from './router.js';
import { S, setProfile, ensureProfile, cachedProfile, totalStars, lang } from './state.js';
import { cancelSpeech } from './speech.js';
import { speechCheck } from './screens-speechcheck.js';
import { aboutDevice } from './screens-about.js';
import { modelBar } from './modelbar.js';

export const AVATARS = ['🦊', '🐼', '🐯', '🦁', '🐸', '🐵', '🐰', '🐻', '🦄', '🐙', '🐶', '🐱', '🐧', '🦉', '🐢', '🐳'];

function langPicker(current, onPick) {
  const wrap = h('div', { class: 'langs' });
  const draw = (sel) => {
    wrap.replaceChildren(...S.vocab.languages.map((l) =>
      h('button', {
        type: 'button', class: 'langbtn' + (l.id === sel ? ' on' : ''), 'data-lang': l.id,
        onclick: () => { onPick(l.id); draw(l.id); },
      }, h('span', { class: 'flag' }, l.flag), h('span', { class: 'lname' }, l.native), h('span', { class: 'lsub' }, l.name))));
  };
  draw(current);
  return wrap;
}

// ---- Who's playing ----
export async function whoScreen(el) {
  const profiles = await api.profiles();
  if (!profiles.length) { go('add', null, true); return; }
  const tiles = profiles.map((p) => {
    const l = S.langs.get(p.lang);
    return h('div', { class: 'tilewrap' },
      h('button', {
        class: 'card tile profile-tile', type: 'button', 'data-id': p.id,
        onclick: () => { setProfile(p.id); go('home'); },
      },
      h('span', { class: 'avatar' }, p.avatar),
      h('span', { class: 'tname' }, p.name),
      h('span', { class: 'tsub' }, `${l ? l.flag : ''} 🧩 ${p.foundCount ?? 0}`)),
      tapCog(p));
  });
  tiles.push(h('div', { class: 'tilewrap' },
    h('button', { class: 'card tile add-tile', type: 'button', id: 'btn-add', onclick: () => go('add') },
      h('span', { class: 'avatar plus' }, '+'), h('span', { class: 'tname' }, 'New'))));
  el.replaceChildren(
    h('h1', { class: 'title' }, "Who's playing?"),
    ...modelBar(),
    h('div', { class: 'grid2' }, tiles));
}

// Grown-ups cog: a plain tap opens the sheet (name, language, speech check, delete).
function tapCog(p) {
  return h('button', {
    class: 'cog', type: 'button', 'aria-label': 'Grown-ups settings', 'data-cog': p.id,
    onclick: (e) => { e.stopPropagation(); if (!document.querySelector('.overlay.modal')) openGrownups(p); },
  }, '⚙️');
}

// Small gate before deleting: a single-digit sum with three answers.
function sumGate() {
  const a = 1 + Math.floor(Math.random() * 8);
  const b = 1 + Math.floor(Math.random() * (9 - a));
  const right = a + b;
  const others = shuffle([1, 2, 3, 4, 5, 6, 7, 8, 9].filter((n) => n !== right)).slice(0, 2);
  return { q: `${a} + ${b} = ?`, right, answers: shuffle([right, ...others]) };
}

function openGrownups(p) {
  let langId = p.lang;
  const name = h('input', { class: 'input', type: 'text', maxlength: '16', value: p.name, 'aria-label': 'Name', id: 'gu-name' });
  const body = h('div', { class: 'card sheet' });
  let modal;
  const main = () => {
    body.replaceChildren(
      h('h2', { class: 'sheet-title' }, '⚙️ Grown-ups'),
      h('label', { class: 'lbl' }, 'Name', name),
      h('div', { class: 'lbl' }, 'Language', langPicker(langId, (id) => { langId = id; })),
      h('button', {
        class: 'btn btn-teal', type: 'button', id: 'gu-save',
        onclick: async () => {
          const nm = name.value.trim();
          if (!nm) return;
          try {
            await api.patchProfile(p.id, { name: nm, lang: langId });
            if (S.profile && S.profile.id === p.id) S.profile = null;
            modal.close();
            go('who', null, true);
          } catch (e) { notice(e.message === 'offline' ? (isLocal() ? "That didn't work. Please try again." : "Can't reach the server.") : e.message); }
        },
      }, 'Save'),
      h('button', { class: 'btn btn-white', type: 'button', id: 'gu-speech', onclick: () => speechCheck(body, { ...p, lang: langId }, main) }, '🎤 Speech check'),
      isLocal() && h('button', { class: 'btn btn-white', type: 'button', id: 'gu-about', onclick: () => aboutDevice(body, main) }, '📱 About this device'),
      h('button', { class: 'btn btn-white', type: 'button', id: 'gu-delete-start', onclick: () => askGate() }, '🗑️ Delete profile'),
      h('button', { class: 'btn btn-white', type: 'button', id: 'gu-close', onclick: () => modal.close() }, 'Close'));
  };
  const askGate = (retry = false) => {
    const g = sumGate();
    body.replaceChildren(
      h('h2', { class: 'sheet-title' }, 'Grown-ups only'),
      h('p', { class: 'sheet-p' }, retry ? 'Not quite. Try this one.' : 'To delete, answer this:'),
      h('div', { class: 'gate-q', id: 'gate-q' }, g.q),
      h('div', { class: 'gate-row' }, g.answers.map((n) =>
        h('button', { class: 'btn btn-sun gate-ans', type: 'button', 'data-n': String(n), onclick: () => (n === g.right ? confirmDelete() : askGate(true)) }, String(n)))),
      h('button', { class: 'btn btn-white', type: 'button', id: 'gate-back', onclick: main }, 'Back'));
  };
  const confirmDelete = () => {
    body.replaceChildren(
      h('h2', { class: 'sheet-title' }, `Delete ${p.name}?`),
      h('p', { class: 'sheet-p' }, 'All their stickers and photos will be gone for good.'),
      h('button', {
        class: 'btn btn-coral', type: 'button', id: 'gu-delete',
        onclick: async () => {
          try {
            await api.deleteProfile(p.id);
            if (S.profileId === p.id) setProfile(null);
            modal.close();
            go('who', null, true);
          } catch (e) { notice(e.message === 'offline' ? (isLocal() ? "That didn't work. Please try again." : "Can't reach the server.") : e.message); }
        },
      }, 'Yes, delete'),
      h('button', { class: 'btn btn-white', type: 'button', onclick: main }, 'Keep it'));
  };
  main();
  modal = openModal(body);
}

// ---- Add profile ----
export async function addScreen(el) {
  let avatar = '';
  let langId = '';
  const name = h('input', { class: 'input', type: 'text', maxlength: '16', placeholder: 'Name', 'aria-label': 'Name', id: 'in-name', autocomplete: 'off' });
  const go_ = h('button', { class: 'btn btn-coral btn-big', type: 'button', id: 'btn-create', disabled: true }, "Let's go!");
  const check = () => { go_.disabled = !(name.value.trim() && avatar && langId); };
  name.addEventListener('input', check);
  const avs = h('div', { class: 'avatars' }, AVATARS.map((a) =>
    h('button', {
      type: 'button', class: 'avbtn', 'data-av': a,
      onclick: (e) => { avatar = a; avs.querySelectorAll('.avbtn').forEach((b) => b.classList.toggle('on', b === e.currentTarget)); check(); },
    }, a)));
  go_.addEventListener('click', async () => {
    go_.disabled = true;
    try {
      const p = await api.createProfile({ name: name.value.trim(), avatar, lang: langId });
      setProfile(p.id);
      go('home', null, true);
    } catch (e) {
      notice(e.message === 'offline' ? (isLocal() ? "That didn't work. Please try again." : "Can't reach the server. Try again in a moment.") : e.message);
      check();
    }
  });
  el.replaceChildren(
    h('div', { class: 'topbar' },
      h('button', { class: 'iconbtn', type: 'button', 'aria-label': 'Back', onclick: () => back('who') }, '←'),
      h('h1', { class: 'title small' }, 'New player')),
    ...modelBar(),
    name, h('p', { class: 'sc-note' }, 'A nickname is fine'), avs,
    langPicker('', (id) => { langId = id; check(); }),
    go_);
}

// ---- Home ----
export async function homeScreen(el) {
  S.run = null;
  S.snapCtx = { mode: 'free' };
  cancelSpeech();
  if (!S.profileId) { go('who', null, true); return; }
  // Draw at once from the profile we already hold; a find still being saved (leaving the reveal) would otherwise keep a blank screen
  // up. The numbers are refreshed in place afterwards (only the stats row is replaced, never a button, so no tap is ever lost).
  const cached = cachedProfile();
  const p = cached || await ensureProfile(true);
  if (!p) { go('who', null, true); return; }
  const l = lang();
  let dead = false;
  const statsRow = () => h('div', { class: 'stats' },
    h('span', { class: 'chip', id: 'stat-found' }, `🧩 ${Object.keys(S.profile.finds).length} found`),
    (!isLocal() || totalStars() > 0) && h('span', { class: 'chip', id: 'stat-stars' }, `⭐ ${totalStars()}`));
  let stats = statsRow();
  el.replaceChildren(
    h('div', { class: 'topbar' },
      h('button', { class: 'chip chip-btn', type: 'button', id: 'btn-switch', onclick: () => { setProfile(null); go('who'); } }, '🔄', h('span', { class: 'chip-av' }, p.avatar)),
      h('span', { class: 'chip' }, l.flag, ' ', l.native)),
    h('div', { class: 'hello' }, h('span', { class: 'avatar sm' }, p.avatar), h('h1', { class: 'title' }, `Hi, ${p.name}!`)),
    ...modelBar(),
    h('button', { class: 'snapbtn', type: 'button', id: 'btn-snap', onclick: () => go('snap') },
      h('span', { class: 'snap-ico' }, '📸'), h('span', { class: 'snap-txt' }, 'SNAP!')),
    stats,
    h('div', { class: 'row2' },
      h('button', { class: 'btn btn-teal btn-tall', type: 'button', id: 'btn-quests', onclick: () => go('quests') }, h('span', { class: 'bi' }, '🗺️'), 'Quests'),
      h('button', { class: 'btn btn-sun btn-tall', type: 'button', id: 'btn-album', onclick: () => go('album') }, h('span', { class: 'bi' }, '📒'), 'Album')));
  if (cached) {
    ensureProfile(true).then((fresh) => {
      if (dead || !fresh || !stats.isConnected) return;
      const next = statsRow();
      stats.replaceWith(next);
      stats = next;
    }).catch(() => { /* keep what we have */ });
  }
  return () => { dead = true; };
}
