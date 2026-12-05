// Snap & Say: boot, routing and global wiring.
import { api, useApi } from './api.js';
import { h, sleep, notice, errorCard, installTouchFeel } from './ui.js';
import { register, startRouter, go, parse } from './router.js';
import { S, indexVocab } from './state.js';
import { unlock, onNoVoice } from './speech.js';
import { whoScreen, addScreen, homeScreen } from './screens-profile.js';
import { snapScreen, resultScreen } from './screens-snap.js';
import { sayScreen } from './screens-say.js';
import { albumScreen } from './screens-album.js';
import { questsScreen } from './screens-quests.js';

const params = new URLSearchParams(location.search);
// Backend: 'server' (default) or 'local' (static site, no server). config.js sets it; ?backend=local|server overrides it for testing.
const cfgBackend = (window.SNAPSAY && window.SNAPSAY.backend) === 'local' ? 'local' : 'server';
const qBackend = params.get('backend');
const backend = qBackend === 'local' || qBackend === 'server' ? qBackend : cfgBackend;
const screen = document.getElementById('screen');
installTouchFeel();

register('who', whoScreen);
register('add', addScreen);
register('home', homeScreen);
register('snap', snapScreen);
register('result', resultScreen);
register('say', sayScreen);
register('album', albumScreen);
register('quests', questsScreen);

// The first tap anywhere unlocks audio (iOS needs a user gesture).
for (const ev of ['pointerdown', 'touchend', 'click']) {
  document.addEventListener(ev, () => unlock(), { once: true, capture: true });
}

onNoVoice((bcp47) => {
  const l = S.vocab?.languages.find((x) => x.bcp47 === bcp47);
  const ios = /iPhone|iPad|iPod/.test(navigator.userAgent);
  if (bcp47 === 'zh-HK') {
    notice(ios
      ? 'Grown-ups: this phone has no Cantonese voice yet. Open Settings > Accessibility > Spoken Content > Voices > Chinese > Cantonese (Hong Kong) and download a voice, for example Sinji.'
      : 'Grown-ups: this device has no Cantonese (Hong Kong) voice yet. Add one in Settings > System > Languages > Text-to-speech.');
    return;
  }
  notice(ios
    ? `Grown-ups: this phone has no ${l ? l.name : 'matching'} voice yet. Open Settings > Accessibility > Spoken Content > Voices, pick ${l ? l.name : 'the language'} and download a voice.`
    : `Grown-ups: this device has no ${l ? l.name : 'matching'} voice yet. Add one in Settings > System > Languages > Text-to-speech.`);
});

// Draw the home-screen icon as a PNG too, since iOS ignores SVG touch icons.
function makeTouchIcon() {
  try {
    const c = document.createElement('canvas');
    c.width = c.height = 180;
    const g = c.getContext('2d');
    g.fillStyle = '#FFF6E5'; g.fillRect(0, 0, 180, 180);
    g.lineWidth = 9; g.strokeStyle = '#1F2A44';
    g.fillStyle = '#FFC83D'; g.beginPath(); g.roundRect(60, 32, 60, 30, 10); g.fill(); g.stroke();
    g.fillStyle = '#FF6B4A'; g.beginPath(); g.roundRect(24, 50, 132, 100, 26); g.fill(); g.stroke();
    g.fillStyle = '#fff'; g.beginPath(); g.arc(90, 100, 33, 0, Math.PI * 2); g.fill(); g.stroke();
    g.fillStyle = '#17B8A6'; g.beginPath(); g.arc(90, 100, 15, 0, Math.PI * 2); g.fill();
    document.getElementById('touch-icon').href = c.toDataURL('image/png');
  } catch { /* keep the SVG */ }
}

async function waitReady() {
  for (;;) {
    const hl = await api.health();
    if (hl.ready !== false) return;
    screen.replaceChildren(h('div', { class: 'center-col' }, h('div', { class: 'card errcard', id: 'waking' },
      h('div', { class: 'big-emoji wobble' }, '😴'), h('p', { class: 'err-title' }, 'Waking up…'))));
    await sleep(1500);
  }
}

// Offline start + install: network-first service worker. Only where the build itself says 'local', so ?backend=local on a
// server-mode origin can never leave a worker behind.
function registerWorker() {
  if (cfgBackend !== 'local' || !('serviceWorker' in navigator)) return;
  const reg = () => navigator.serviceWorker.register(new URL('../sw.js', import.meta.url), { scope: new URL('../', import.meta.url).href })
    .catch((e) => console.warn('[snap-and-say] service worker not registered:', e && e.message));
  if (document.readyState === 'complete') reg(); else window.addEventListener('load', reg, { once: true });
}

async function boot() {
  try {
    const local = backend === 'local' && params.get('mock') !== '1';
    if (params.get('mock') === '1') {
      const m = await import('./mock-api.js');
      useApi(await m.createMock(params));
    } else if (local) {
      const m = await import('./local-api.js');
      useApi(m.createLocalApi(), 'local');
      const ms = await import('./model-status.js');
      window.__snapsay = { model: ms.modelStatus }; // test/diagnostic hook
      m.startModel(); // download + start the recogniser in the background; the app is usable meanwhile
      registerWorker();
    }
    if (!local) await waitReady();
    indexVocab(await api.vocab());
    if (!parse().name) go(S.profileId ? 'home' : 'who', null, true);
    await startRouter();
  } catch (e) {
    errorCard(screen, e, boot);
  }
}

if (backend !== 'local') makeTouchIcon(); // local builds ship real PNG icons (manifest + apple-touch-icon)
boot();
