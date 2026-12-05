// Small DOM helpers and shared UI pieces.
import { chime } from './speech.js';
import { isLocal } from './api.js';

export const $ = (s, r = document) => r.querySelector(s);

export function h(tag, props, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'style') el.style.cssText = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2).toLowerCase(), v);
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const k of kids.flat(Infinity)) {
    if (k == null || k === false) continue;
    el.append(k.nodeType ? k : document.createTextNode(String(k)));
  }
  return el;
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const pick = (a) => a[Math.floor(Math.random() * a.length)];
export function shuffle(a) {
  a = [...a];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

export function tilt(seed) {
  let n = 0;
  for (const c of String(seed)) n = (n * 31 + c.charCodeAt(0)) | 0;
  return (Math.abs(n) % 9) - 4 + 'deg';
}

export function stars(n, cls = '') {
  return h('span', { class: 'stars ' + cls, role: 'img', 'aria-label': n + ' stars' },
    [1, 2, 3].map((i) => h('span', { class: 'star' + (i <= n ? ' on' : '') }, '★')));
}

export function sticker({ photo, emoji, id, cls = '' }) {
  const el = h('div', { class: 'sticker ' + cls, style: `--tilt:${tilt(id || emoji || 'x')}` });
  if (photo) el.append(h('img', { src: photo, alt: '', draggable: 'false' }));
  else el.append(h('span', { class: 'sticker-emoji' }, emoji || '⭐'));
  return el;
}

export function iconBtn(label, onclick, cls = '') {
  return h('button', { class: 'iconbtn ' + cls, type: 'button', onclick, 'aria-label': label }, label);
}

const COLORS = ['#FF6B4A', '#17B8A6', '#FFC83D', '#FF9EB5', '#1F2A44', '#fff'];
export function confetti(n = 44) {
  const wrap = h('div', { class: 'confetti', 'aria-hidden': 'true' });
  for (let i = 0; i < n; i++) {
    wrap.append(h('i', {
      style: `left:${Math.random() * 100}%;background:${COLORS[i % COLORS.length]};` +
        `--dx:${Math.round((Math.random() - 0.5) * 160)}px;--r:${Math.round(Math.random() * 720)}deg;` +
        `animation-delay:${(Math.random() * 0.4).toFixed(2)}s;animation-duration:${(1.4 + Math.random() * 0.9).toFixed(2)}s`,
    }));
  }
  document.body.append(wrap);
  setTimeout(() => wrap.remove(), 2800);
}

// Pop-up celebration. Resolves when dismissed or after `ms`.
export function celebrate({ title, emoji, ms = 1800, sound = true }) {
  return new Promise((resolve) => {
    if (sound) chime('new');
    confetti();
    const o = h('div', { class: 'overlay celebrate', role: 'status' },
      h('div', { class: 'pop card' },
        h('div', { class: 'pop-emoji' }, emoji || '⭐'),
        h('div', { class: 'pop-title' }, title)));
    let done = false;
    const end = () => { if (done) return; done = true; o.remove(); resolve(); };
    o.addEventListener('click', end);
    document.body.append(o);
    setTimeout(end, ms);
  });
}

export function notice(text, ms = 14000) {
  document.querySelector('.notice')?.remove();
  const n = h('div', { class: 'notice card', role: 'status' },
    h('p', null, text),
    h('button', { class: 'notice-x', type: 'button', 'aria-label': 'Close', onclick: () => n.remove() }, '✕'));
  document.body.append(n);
  setTimeout(() => n.remove(), ms);
}

export function openModal(content, { onClose } = {}) {
  const o = h('div', { class: 'overlay modal' });
  const close = () => { o.remove(); onClose?.(); };
  o.addEventListener('click', (e) => { if (e.target === o) close(); });
  o.append(content);
  document.body.append(o);
  return { close, el: o };
}

export function errorCard(el, err, retry, goHome) {
  const msg = !err || err.status === 0 || err.message === 'offline'
    ? (isLocal() ? "I can't load everything right now. Check the internet and try again." : "I can't reach the sticker helper right now. Is the Mac awake and on the same Wi-Fi?")
    : err.message || 'Something went wrong.';
  el.replaceChildren(h('div', { class: 'center-col' },
    h('div', { class: 'card errcard' },
      h('div', { class: 'big-emoji wobble' }, '🐙'),
      h('p', { class: 'err-title' }, 'Oopsie!'),
      h('p', { class: 'err-msg' }, msg),
      retry && h('button', { class: 'btn btn-coral', type: 'button', onclick: retry }, '🔄 Try again'),
      goHome && h('button', { class: 'btn btn-white', type: 'button', onclick: goHome }, '🏠 Home'))));
}
