// Randomized multi-device simulation against the real server store.
//
// Each run: several devices with skewed clocks make random changes (create,
// edit, sell, void, restock, count) while syncing at random moments over a
// network that drops requests, and sometimes drops the *response* after the
// server committed. At the end every device syncs until quiet, and all of them
// must show exactly the same products, stock, sales and conflicts.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MemoryStore, NetworkError, OpError, SyncClient, commands, fingerprint, listProducts, listSales } from '@kade/core';
import { openStore } from '../src/store.js';
import { handleSync } from '../src/sync.js';

function rng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Network between a device and the server, with injectable failures. */
function flakyTransport(server, clock, random, failRate) {
  let up = true;
  return {
    setUp(v) {
      up = v;
    },
    async sync(body) {
      if (!up || random() < failRate) throw new NetworkError('request lost');
      // round-trip through JSON, like the wire
      const res = handleSync(server, JSON.parse(JSON.stringify(body)), { now: clock.t, maxDriftMs: 3_600_000, pageSize: 25 });
      if (random() < failRate) throw new NetworkError('response lost'); // server committed, device never heard
      return JSON.parse(JSON.stringify(res));
    },
  };
}

async function simulate(seed, { devices = 4, steps = 300, failRate = 0.25 } = {}) {
  const random = rng(seed);
  const pick = (xs) => xs[Math.floor(random() * xs.length)];
  const clock = { t: 1_700_000_000_000 };
  const server = openStore(':memory:');

  const replicas = [];
  for (let i = 0; i < devices; i++) {
    const skew = Math.round((random() - 0.5) * 120_000); // up to ±1 min wrong
    const transport = flakyTransport(server, clock, random, failRate);
    const client = new SyncClient({ store: new MemoryStore(), transport, now: () => clock.t + skew });
    await client.open();
    client.scheduleSync = () => {}; // the simulation decides when to sync
    replicas.push({ client, transport });
  }

  const tryCommit = async (client, command, ...args) => {
    try {
      await client.commit(command, ...args);
    } catch (err) {
      if (!(err instanceof OpError)) throw err;
    }
  };

  for (let step = 0; step < steps; step++) {
    clock.t += Math.floor(random() * 5000);
    const { client, transport } = pick(replicas);
    if (random() < 0.05) transport.setUp(random() < 0.5); // device goes in or out of coverage
    const products = listProducts(client.state, { includeDeleted: true });
    const r = random();
    if (r < 0.2 || products.length === 0) {
      await tryCommit(client, commands.createProduct, {
        name: `P${step}`,
        priceCents: 100 + Math.floor(random() * 900),
        initialStock: Math.floor(random() * 10),
      });
    } else if (r < 0.45) {
      const lines = Array.from({ length: 1 + Math.floor(random() * 3) }, () => ({
        productId: pick(products).id,
        qty: 1 + Math.floor(random() * 3),
      }));
      await tryCommit(client, commands.recordSale, lines);
    } else if (r < 0.55) {
      const field = pick(['name', 'priceCents', 'sku', 'deleted']);
      const value = { name: `N${Math.floor(random() * 4)}`, priceCents: Math.floor(random() * 4) * 50, sku: `S${step}`, deleted: random() < 0.3 }[field];
      await tryCommit(client, commands.updateProduct, pick(products).id, { [field]: value });
    } else if (r < 0.62) {
      await tryCommit(client, commands.countStock, pick(products).id, Math.floor(random() * 10));
    } else if (r < 0.68) {
      await tryCommit(client, commands.adjustStock, pick(products).id, 1 + Math.floor(random() * 5), 'restock');
    } else if (r < 0.73) {
      const sales = listSales(client.state);
      if (sales.length) await tryCommit(client, commands.voidSale, pick(sales).id, 'sim');
    } else if (r < 0.78) {
      const p = products.find((x) => x.conflicts.length);
      if (p) await tryCommit(client, commands.resolveConflict, p.id, p.conflicts[0].field, p.conflicts[0].kept.value);
    } else {
      await client.sync();
    }
  }

  // Heal the network and let everyone catch up. Two passes: the first pass
  // pushes, the second pulls what devices synced after us pushed.
  for (const { transport } of replicas) transport.setUp(true);
  for (let pass = 0; pass < 3; pass++) {
    for (const { client, transport } of replicas) {
      transport.setUp(true);
      for (let tries = 0; tries < 50; tries++) {
        const s = await client.sync();
        if (s.phase === 'idle') break;
      }
    }
  }
  for (const { transport } of replicas) transport.setUp(true);
  return { replicas, server };
}

/** Point at the first differing record instead of dumping two huge strings. */
function firstDifference(a, b) {
  const A = JSON.parse(a);
  const B = JSON.parse(b);
  for (const key of Object.keys(A)) {
    const n = Math.max(A[key].length, B[key].length);
    for (let i = 0; i < n; i++) {
      const x = JSON.stringify(A[key][i]);
      const y = JSON.stringify(B[key][i]);
      if (x !== y) return `${key}[${i}]\n  device 0: ${x}\n  device n: ${y}`;
    }
  }
  return 'no difference';
}

for (const seed of [1, 2, 3, 42, 1337, 2024, 9001, 31337]) {
  test(`replicas converge under a lossy network (seed ${seed})`, async () => {
    const { replicas, server } = await simulate(seed);
    const prints = replicas.map((r) => fingerprint(r.client.state));
    for (let i = 1; i < prints.length; i++) {
      assert.ok(prints[i] === prints[0], `device ${i} diverged: ${firstDifference(prints[0], prints[i])}`);
    }

    const total = replicas[0].client.state.seen.size;
    assert.equal(server.opCount(), total, 'server holds exactly the union of ops, no duplicates');
    for (const { client } of replicas) assert.equal(client.status.pending, 0);

    // Stock is the sum of movements minus non-voided sales, on every device.
    const s = replicas[0].client.state;
    const expected = new Map();
    for (const [pid, moves] of s.movements) expected.set(pid, moves.reduce((n, m) => n + m.delta, 0));
    for (const sale of listSales(s)) {
      if (sale.voided) continue;
      for (const l of sale.lines) expected.set(l.productId, (expected.get(l.productId) ?? 0) - l.qty);
    }
    for (const [pid, n] of expected) assert.equal(s.stock.get(pid) ?? 0, n, `stock of ${pid}`);
  });
}

test('a device that rejoins after a long time offline catches up through many pages', async () => {
  const { replicas, server } = await simulate(7, { devices: 2, steps: 50, failRate: 0 });
  const late = new SyncClient({
    store: new MemoryStore(),
    transport: { sync: (b) => Promise.resolve(handleSync(server, b, { now: Date.now(), maxDriftMs: 1e12, pageSize: 5 })) },
  });
  await late.open();
  late.scheduleSync = () => {};
  await late.sync();
  assert.equal(fingerprint(late.state), fingerprint(replicas[0].client.state));
});
