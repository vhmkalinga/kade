import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { tmpdir } from 'node:os';
import { request } from 'node:http';
import { MemoryStore, SyncClient, commands, fingerprint, httpTransport, listProducts, productView } from '@kade/core';
import { createApp } from '../src/app.js';
import { openStore } from '../src/store.js';

const TOKEN = 'test-token-0123456789abcdef';
let dir;
let webDir;

before(() => {
  dir = mkdtempSync(join(tmpdir(), 'kade-http-'));
  webDir = join(dir, 'web');
  mkdirSync(join(webDir, 'assets'), { recursive: true });
  writeFileSync(join(webDir, 'index.html'), '<!doctype html><title>Kade</title>');
  writeFileSync(join(webDir, 'assets', 'app-abc123.js'), 'console.log(1)');
  writeFileSync(join(dir, 'secret.txt'), 'nope');
});
after(() => rmSync(dir, { recursive: true, force: true }));

async function serve(opts = {}) {
  const store = opts.store ?? openStore(':memory:');
  const logs = [];
  const server = createApp({ store, token: TOKEN, webDir, log: (e) => logs.push(e), ...opts });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  return {
    store,
    base,
    logs,
    close: () =>
      new Promise((r) => {
        server.close(r);
        server.closeAllConnections();
      }),
  };
}

/** POST with only headers sent, so a size check on Content-Length is deterministic. */
function rawPost(base, headers) {
  return new Promise((resolve, reject) => {
    const req = request(`${base}/v1/sync`, { method: 'POST', headers }, (res) => {
      res.resume();
      resolve(res.statusCode);
    });
    req.on('error', reject);
    req.flushHeaders();
  });
}

async function device(base, token = TOKEN) {
  const client = new SyncClient({ store: new MemoryStore(), transport: httpTransport({ baseUrl: base, token }) });
  await client.open();
  client.scheduleSync = () => {};
  return client;
}

test('health, auth and routing', async () => {
  const s = await serve();
  try {
    assert.deepEqual(await (await fetch(`${s.base}/healthz`)).json(), { ok: true, ops: 0 });
    assert.equal((await fetch(`${s.base}/v1/sync`, { method: 'POST', body: '{}' })).status, 401);
    const auth = { authorization: `Bearer ${TOKEN}` };
    assert.equal((await fetch(`${s.base}/v1/sync`, { method: 'POST', headers: auth, body: '{not json' })).status, 400);
    assert.equal((await fetch(`${s.base}/v1/sync`, { method: 'POST', headers: auth, body: '{}' })).status, 400);
    assert.equal((await fetch(`${s.base}/v1/nope`, { headers: auth })).status, 404);
    // Declared too large: refused before any of the body is read.
    assert.equal(await rawPost(s.base, { ...auth, 'content-length': String(3 * 1024 * 1024) }), 413);
    // Undeclared (chunked) and too large: refused once the limit is crossed. The
    // server may close the socket while the client is still sending, so a reset
    // is as good as a 413; either way the server must stay up.
    const big = await fetch(`${s.base}/v1/sync`, { method: 'POST', headers: auth, body: 'x'.repeat(3 * 1024 * 1024) }).then(
      (r) => r.status,
      () => 'reset',
    );
    assert.ok(big === 413 || big === 'reset', String(big));
    assert.equal((await fetch(`${s.base}/healthz`)).status, 200);
    assert.equal((await fetch(`${s.base}/`, { method: 'DELETE' })).status, 405);
  } finally {
    await s.close();
  }
});

test('serves the app shell with the right caching, and nothing outside it', async () => {
  const s = await serve();
  try {
    const shell = await fetch(`${s.base}/sales`); // client-side route
    assert.equal(shell.status, 200);
    assert.equal(shell.headers.get('cache-control'), 'no-cache');
    assert.match(await shell.text(), /Kade/);
    const asset = await fetch(`${s.base}/assets/app-abc123.js`);
    assert.match(asset.headers.get('cache-control'), /immutable/);
    assert.equal(asset.headers.get('content-type'), 'text/javascript; charset=utf-8');
    assert.equal((await fetch(`${s.base}/assets/missing.js`)).status, 404);
    assert.equal((await fetch(`${s.base}/..%2fsecret.txt`)).status, 404);
    assert.equal((await fetch(`${s.base}/`, { method: 'HEAD' })).status, 200);
    assert.equal((await fetch(`${s.base}/%E0%A4%A`)).status, 400);
    assert.equal(s.logs.filter((e) => e.level === 'error').length, 0);
  } finally {
    await s.close();
  }
  // A relative WEB_DIR still serves files.
  const rel = await serve({ webDir: relative(process.cwd(), webDir) });
  try {
    assert.equal((await fetch(`${rel.base}/assets/app-abc123.js`)).status, 200);
  } finally {
    await rel.close();
  }
  const bare = await serve({ webDir: null });
  try {
    assert.equal((await fetch(`${bare.base}/`)).status, 404);
  } finally {
    await bare.close();
  }
});

test('two shop devices work offline, then sync over HTTP to the same state', async () => {
  const s = await serve();
  try {
    const till = await device(s.base);
    const phone = await device(s.base);

    await till.commit(commands.createProduct, { name: 'Rice 1kg', priceCents: 26000, initialStock: 10 });
    await till.sync();
    await phone.sync();
    const id = listProducts(phone.state)[0].id;

    // connection drops: both keep selling, the owner reprices on the phone
    await till.commit(commands.recordSale, [{ productId: id, qty: 3 }]);
    await phone.commit(commands.recordSale, [{ productId: id, qty: 2 }]);
    await phone.commit(commands.updateProduct, id, { priceCents: 27500 });
    assert.equal(till.status.pending, 1);

    await till.sync();
    await phone.sync();
    await till.sync();

    assert.equal(fingerprint(till.state), fingerprint(phone.state));
    const p = productView(till.state, id);
    assert.equal(p.stock, 5);
    assert.equal(p.priceCents, 27500);
    assert.equal(till.status.pending, 0);
    assert.equal(till.status.phase, 'idle');

    const devices = await (await fetch(`${s.base}/v1/devices`, { headers: { authorization: `Bearer ${TOKEN}` } })).json();
    assert.equal(devices.devices.length, 2);
    assert.equal(devices.head, 8); // 5 create ops, 2 sales, 1 price edit
    assert.ok(s.logs.some((l) => l.msg === 'sync'));
  } finally {
    await s.close();
  }
});

test('a wrong token stops syncing without losing local work', async () => {
  const s = await serve();
  try {
    const d = await device(s.base, 'wrong-token-xxxxxxxxxx');
    await d.commit(commands.createProduct, { name: 'Tea', priceCents: 100 });
    const status = await d.sync();
    assert.equal(status.phase, 'unauthorized');
    assert.equal(status.pending, 4);
    d.scheduleSync(); // no-op while unauthorized
  } finally {
    await s.close();
  }
});

test('an unreachable server leaves the device offline with work queued', async () => {
  const s = await serve();
  await s.close();
  const d = await device(s.base);
  d.scheduleSync = SyncClient.prototype.scheduleSync; // exercise the real backoff path
  await d.commit(commands.createProduct, { name: 'Tea', priceCents: 100 });
  const status = await d.sync();
  assert.equal(status.phase, 'offline');
  assert.equal(status.pending, 4);
  d.stop();
});

test('after the server loses its data, devices re-push their history', async () => {
  const first = await serve();
  const a = await device(first.base);
  const b = await device(first.base);
  await a.commit(commands.createProduct, { name: 'Soap', priceCents: 9000, initialStock: 4 });
  await b.commit(commands.createProduct, { name: 'Salt', priceCents: 6000, initialStock: 9 });
  await a.sync();
  await b.sync();
  await a.sync();
  const before = fingerprint(a.state);
  await first.close();

  // A brand-new, empty server at a new address (a restore that lost everything).
  const second = await serve();
  try {
    for (const d of [a, b]) d.setTransport(httpTransport({ baseUrl: second.base, token: TOKEN }));
    a.stop();
    b.stop();
    await a.sync();
    await b.sync();
    await a.sync();
    assert.equal(second.store.opCount(), a.state.seen.size);

    const fresh = await device(second.base);
    await fresh.sync();
    assert.equal(fingerprint(fresh.state), before);
  } finally {
    await second.close();
  }
});

test('ops stamped by a clock far in the future are refused and the clock recovers', async () => {
  const s = await serve({ maxDriftMs: 60_000 });
  try {
    let skew = 2 * 24 * 3600_000; // device thinks it is two days ahead
    const client = new SyncClient({
      store: new MemoryStore(),
      transport: httpTransport({ baseUrl: s.base, token: TOKEN }),
      now: () => Date.now() + skew,
    });
    await client.open();
    client.scheduleSync = () => {};
    await client.commit(commands.createProduct, { name: 'Future', priceCents: 100 });
    await client.sync();
    assert.equal(client.status.rejected.length, 4);
    assert.equal(listProducts(client.state).length, 0, 'refused ops are removed locally too');

    // The clock now runs on server-corrected time: new work is accepted.
    await client.commit(commands.createProduct, { name: 'Now', priceCents: 100 });
    await client.sync();
    assert.equal(client.status.pending, 0);
    assert.equal(s.store.opCount(), 4);
    assert.ok(Math.abs(client.meta.clockOffsetMs + skew) < 5000, 'offset cancels the skew');
  } finally {
    await s.close();
  }
});

test('two tabs sharing one device store stay consistent', async () => {
  const s = await serve();
  try {
    const shared = new MemoryStore();
    const tabA = new SyncClient({ store: shared, transport: httpTransport({ baseUrl: s.base, token: TOKEN }) });
    const tabB = new SyncClient({ store: shared, transport: httpTransport({ baseUrl: s.base, token: TOKEN }) });
    await tabA.open();
    await tabB.open();
    tabA.scheduleSync = tabB.scheduleSync = () => {};
    assert.equal(tabA.deviceId, tabB.deviceId);
    assert.notEqual(tabA.replica, tabB.replica);

    const other = await device(s.base);
    await other.commit(commands.createProduct, { name: 'Bread', priceCents: 18000, initialStock: 3 });
    await other.sync();

    await tabA.commit(commands.createProduct, { name: 'Jam', priceCents: 50000 });
    await tabA.sync(); // pulls Bread, advances the shared cursor
    await tabB.sync(); // sees the cursor moved and reloads before syncing
    assert.equal(fingerprint(tabA.state), fingerprint(tabB.state));
    assert.equal(listProducts(tabB.state).length, 2);
  } finally {
    await s.close();
  }
});

test('concurrent sync calls share one run', async () => {
  const s = await serve();
  try {
    const d = await device(s.base);
    await d.commit(commands.createProduct, { name: 'Oil', priceCents: 100 });
    const [x, y] = [d.sync(), d.sync()];
    assert.equal(x, y);
    await x;
    const seen = [];
    const off = d.subscribe(() => seen.push(d.getSnapshot().status.phase));
    await d.sync();
    off();
    assert.deepEqual(seen.at(-1), 'idle');
    const unconfigured = new SyncClient({ store: new MemoryStore() });
    await unconfigured.open();
    assert.equal((await unconfigured.sync()).phase, 'unconfigured');
  } finally {
    await s.close();
  }
});
