// Wires the core SyncClient to the browser: IndexedDB, HTTP, connectivity
// events, other tabs (BroadcastChannel + Web Locks) and saved settings.

import { NetworkError, SyncClient, httpTransport } from '@kade/core';
import { openIdbStore } from './idb-store.js';

const SETTINGS_KEY = 'kade.settings';

export function loadSettings() {
  try {
    return { serverUrl: location.origin, token: '', simulateOffline: false, ...JSON.parse(localStorage.getItem(SETTINGS_KEY)) };
  } catch {
    return { serverUrl: location.origin, token: '', simulateOffline: false };
  }
}

export function saveSettings(patch) {
  const next = { ...loadSettings(), ...patch };
  localStorage.setItem(SETTINGS_KEY, JSON.stringify(next));
  return next;
}

/** A link like https://shop.example/#pair=TOKEN pairs this device with the server. */
function consumePairingLink() {
  const m = /^#pair=(.+)$/.exec(location.hash);
  if (!m) return;
  saveSettings({ token: decodeURIComponent(m[1]), serverUrl: location.origin });
  history.replaceState(null, '', location.pathname + location.search);
}

function makeTransport(settings) {
  if (!settings.token) return null;
  const http = httpTransport({ baseUrl: settings.serverUrl, token: settings.token });
  return {
    sync(body) {
      if (loadSettings().simulateOffline) return Promise.reject(new NetworkError('offline (simulated)'));
      if (!navigator.onLine) return Promise.reject(new NetworkError('no connection'));
      return http.sync(body);
    },
  };
}

export async function startRuntime() {
  consumePairingLink();
  const channel = 'BroadcastChannel' in self ? new BroadcastChannel('kade-ops') : null;
  const store = await openIdbStore();

  const client = new SyncClient({
    store,
    transport: makeTransport(loadSettings()),
    // One tab syncs at a time; the others pick up results from IndexedDB.
    withLock: (fn) => (navigator.locks ? navigator.locks.request('kade-sync', fn) : fn()),
    onLocalChange: () => channel?.postMessage('changed'),
  });
  await client.open();

  channel?.addEventListener('message', () => client.reload());
  addEventListener('online', () => client.scheduleSync(0));
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') client.scheduleSync(0);
  });
  client.start();

  return {
    client,
    applySettings(patch) {
      const s = saveSettings(patch);
      client.setTransport(makeTransport(s));
      return s;
    },
    async fetchDevices() {
      const s = loadSettings();
      const res = await fetch(new URL('/v1/devices', s.serverUrl), { headers: { authorization: `Bearer ${s.token}` } });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return res.json();
    },
  };
}
