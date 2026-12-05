// "Getting ready…" card for the on-device recogniser download. Only exists in local mode, and removes itself once ready.
import { isLocal } from './api.js';
import { h } from './ui.js';
import { modelStatus, subscribe, requestRetry } from './model-status.js';

const mb = (n) => (n / 1048576).toFixed(1);

// Fills `box` for a given status. Shared by the home/who bar and the snap screen's "almost ready" panel.
export function drawModelStatus(box, s, { almost = false } = {}) {
  if (s.state === 'error') {
    box.replaceChildren(
      h('div', { class: 'mb-err-title' }, '😴 The picture brain could not start'),
      h('p', { class: 'mb-reason', id: 'mb-reason' }, s.reason),
      s.detail && h('p', { class: 'mb-detail' }, s.detail),
      h('button', { class: 'btn btn-coral', type: 'button', id: 'mb-retry', onclick: () => requestRetry() }, '🔄 Try again'));
    return;
  }
  if (s.state === 'ready') {
    box.replaceChildren(h('div', { class: 'mb-title', id: 'mb-title' }, '✅ Ready!'));
    return;
  }
  const starting = s.stage === 'starting';
  const pct = starting ? 100 : s.total > 0 ? Math.min(99, Math.floor((100 * s.loaded) / s.total)) : 0;
  const lead = almost ? 'Almost ready' : 'Getting ready';
  box.replaceChildren(
    h('div', { class: 'mb-title', id: 'mb-title' }, `${almost ? '⏳' : '🧠'} ${starting ? 'Waking up…' : `${lead}… ${pct}%`}`),
    h('div', { class: 'progress mb-bar', id: 'mb-bar', role: 'progressbar', 'aria-valuenow': String(pct), 'aria-valuemin': '0', 'aria-valuemax': '100' }, h('i', { style: `width:${pct}%` })),
    h('div', { class: 'mb-small', id: 'mb-small' }, s.total > 0 && !starting
      ? `Grown-ups: ${mb(s.loaded)} of ${mb(s.total)} MB. This only happens the first time; after that it starts straight away, even offline.`
      : 'Grown-ups: this only happens the first time.'));
}

// Returns [] or [element], to be spread into replaceChildren(...) (a bare null would print "null"). It unsubscribes itself once it has left the page.
export function modelBar() {
  if (!isLocal() || modelStatus().state === 'ready') return [];
  const el = h('div', { class: 'card modelbar', id: 'modelbar' });
  let attached = false;
  let unsub = null;
  let removing = false;
  unsub = subscribe((s) => {
    if (el.isConnected) attached = true;
    else if (attached) { if (unsub) unsub(); return; }
    drawModelStatus(el, s);
    if (s.state === 'ready' && !removing) {
      removing = true;
      setTimeout(() => { el.remove(); if (unsub) unsub(); }, 1200);
    }
  });
  return [el];
}
