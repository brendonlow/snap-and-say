// Grown-ups "About this device" (local mode): where the album lives, how much room it has, which picture brain runs.
import { h } from './ui.js';
import { modelStatus } from './model-status.js';

const mb = (n) => (n / 1048576).toFixed(n < 10485760 ? 1 : 0);

export function aboutDevice(body, onBack) {
  const row = (id, k, v) => h('div', { class: 'sc-info-row', id }, h('b', null, k + ': '), v);
  const list = h('div', { class: 'sc-info', id: 'about-list' }, h('div', { class: 'sc-info-row' }, 'Checking…'));
  body.replaceChildren(
    h('h2', { class: 'sheet-title' }, '📱 About this device'),
    list,
    h('p', { class: 'sc-note', id: 'about-speech' }, "Photos and progress stay on this phone, in this browser. There are no accounts, no tracking and no ads. When your child says a word, the phone's own speech recognition (Apple's or Google's) handles the audio."),
    h('p', { class: 'sc-note' }, 'This page is hosted on GitHub, which can see ordinary web-visit details such as your IP address, like any website host.'),
    h('button', { class: 'btn btn-white', type: 'button', id: 'about-back', onclick: onBack }, '← Back'));
  import('./local-api.js').then((m) => m.aboutInfo()).then((a) => {
    const rec = a.recogniser;
    const ms = modelStatus();
    const brain = rec.ready ? `${rec.model} (${rec.backend}${rec.inWorker ? ', in a background worker' : ''})`
      : ms.state === 'error' ? `not running: ${ms.reason}` : 'still getting ready';
    const v = a.version;
    list.replaceChildren(
      row('ab-version', 'App version', v ? `${v.hash} (built ${String(v.builtAt).replace('T', ' ').slice(0, 16)} UTC)` : 'development copy (not a built version)'),
      row('ab-persisted', 'Protected from clean-up', a.persisted === true ? 'yes, the browser agreed to keep the album'
        : a.persisted === false ? `no${a.persistAsked ? ' (the browser said no; it may clear the album if the phone runs very low on space)' : ' (not asked yet; it is asked after the first profile)'}`
          : 'this browser cannot say'),
      row('ab-storage', 'Space used', a.usage != null ? `${mb(a.usage)} MB${a.quota ? ` of about ${mb(a.quota)} MB available` : ''}` : 'this browser cannot say'),
      row('ab-model', 'Picture brain', brain),
      row('ab-offline', 'Works offline', a.offlineReady ? 'yes' : 'not yet (opens offline after the next visit)'),
      row('ab-secure', 'Secure page (https)', a.secure ? 'yes' : 'no'));
  }).catch((e) => { list.replaceChildren(h('div', { class: 'sc-info-row' }, `Could not read the details: ${e && e.message}`)); });
}
