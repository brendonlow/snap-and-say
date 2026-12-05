// Shared status of the on-device recogniser (local mode only; stays 'idle' in server mode).
// state: 'idle' | 'loading' | 'ready' | 'error'. Screens subscribe to draw the "Getting ready" bar.
const st = { state: 'idle', loaded: 0, total: 0, stage: '', reason: '', detail: '' };
const subs = new Set();
let retryFn = null;

export const modelStatus = () => ({ ...st });

export function setModelStatus(patch) {
  Object.assign(st, patch);
  for (const f of [...subs]) { try { f({ ...st }); } catch { /* one bad listener must not stop the others */ } }
}

// Calls f now and on every change. Returns an unsubscribe function.
export function subscribe(f) {
  subs.add(f);
  try { f({ ...st }); } catch { /* ignore */ }
  return () => subs.delete(f);
}

export const onRetry = (fn) => { retryFn = fn; };
export const requestRetry = () => { if (retryFn) retryFn(); };
