// Tiny hash router. Screens are functions (el, arg) => cleanup | Promise<cleanup>.
import { h, errorCard, nav } from './ui.js';

const routes = {};
let cleanup = null;
let token = 0;
let renders = 0;

export function register(name, fn) { routes[name] = fn; }

export function parse() {
  const [name = '', ...rest] = location.hash.replace(/^#\/?/, '').split('/');
  return { name, arg: rest.length ? decodeURIComponent(rest.join('/')) : '' };
}

export function go(name, arg, replace = false) {
  const hash = '#/' + name + (arg ? '/' + encodeURIComponent(arg) : '');
  if (location.hash === hash) return render();
  if (replace) location.replace(hash);
  else location.hash = hash;
}

// Go back in history if we have been navigating inside the app, else to a fallback screen.
export function back(fallback = 'home') {
  if (renders > 1) history.back();
  else go(fallback, null, true);
}

export async function render() {
  const my = ++token;
  renders++;
  nav.at = performance.now();
  if (cleanup) { try { cleanup(); } catch { /* ignore */ } cleanup = null; }
  const { name, arg } = parse();
  const fn = routes[name] || routes.home;
  const el = document.getElementById('screen');
  const spin = h('div', { class: 'spinner', 'aria-hidden': 'true' }, '🐙');
  el.replaceChildren(spin);
  el.className = 'screen screen-' + (routes[name] ? name : 'home');
  el.scrollTop = 0;
  let c;
  try {
    c = await fn(el, arg);
  } catch (e) {
    if (my === token) errorCard(el, e, render, () => go('home', null, true));
    return;
  }
  spin.remove();
  if (my !== token) { try { c?.(); } catch { /* ignore */ } return; }
  cleanup = c || null;
}

let started = false;
export function startRouter() {
  if (!started) { started = true; window.addEventListener('hashchange', render); }
  return render();
}
