import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApp } from './app.js';
import { openStore } from './store.js';

const log = (entry) => console.log(JSON.stringify({ time: new Date().toISOString(), level: 'info', ...entry }));

const token = process.env.SYNC_TOKEN ?? '';
if (token.length < 16) {
  console.error('SYNC_TOKEN must be set to at least 16 characters (e.g. `openssl rand -hex 24`).');
  process.exit(1);
}

const port = Number(process.env.PORT ?? 8787);
const dbPath = process.env.DB_PATH ?? resolve('data/kade.db');
const defaultWeb = fileURLToPath(new URL('../../web/dist', import.meta.url));
const webDir = process.env.WEB_DIR ?? (existsSync(defaultWeb) ? defaultWeb : null);

const store = openStore(dbPath);
const server = createApp({
  store,
  token,
  webDir,
  maxDriftMs: Number(process.env.MAX_CLOCK_DRIFT_MS ?? 10 * 60_000),
  log,
});

server.listen(port, () => {
  log({ msg: 'listening', port, db: dbPath, web: webDir ?? 'not built', epoch: store.epoch });
  if (process.env.PRINT_PAIRING_LINK === '1') {
    console.log(`\n  Pair a device: http://localhost:${port}/#pair=${encodeURIComponent(token)}\n`);
  }
});

const shutdown = (signal) => {
  log({ msg: 'shutting down', signal });
  server.close(() => {
    store.close();
    process.exit(0);
  });
  setTimeout(() => process.exit(1), 10_000).unref();
};
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
