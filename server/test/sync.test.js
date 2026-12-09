import { test } from 'node:test';
import assert from 'node:assert/strict';
import { formatStamp } from '@kade/core';
import { openStore } from '../src/store.js';
import { handleSync, RequestError } from '../src/sync.js';

const NOW = 1_700_000_000_000;
const opts = { now: NOW, maxDriftMs: 60_000, pageSize: 3 };
const stamp = (node, n, wall = NOW - 1000) => formatStamp({ wall, counter: n, node });
const adjust = (node, n, extra = {}) => ({
  id: stamp(node, n),
  type: 'stock.adjust',
  productId: 'abcdefgh',
  delta: 1,
  reason: 'restock',
  ...extra,
});

test('pushes are stored once, and retries are acknowledged', () => {
  const store = openStore(':memory:');
  const op = adjust('deviceaa', 1);
  const first = handleSync(store, { deviceId: 'deviceaa', cursor: 0, ops: [op] }, opts);
  assert.deepEqual(first.accepted, [op.id]);
  assert.deepEqual(first.ops, [], 'own ops are not echoed back');
  assert.equal(first.cursor, 1);
  assert.equal(first.epoch, store.epoch);

  const retry = handleSync(store, { deviceId: 'deviceaa', cursor: 0, ops: [op] }, opts);
  assert.deepEqual(retry.accepted, [op.id]);
  assert.equal(store.opCount(), 1);
  assert.equal(store.devices()[0].pushed, 1);
});

test('pull pages through other devices\' ops in server order', () => {
  const store = openStore(':memory:');
  const ops = [1, 2, 3, 4, 5].map((n) => adjust('deviceaa', n));
  handleSync(store, { deviceId: 'deviceaa', ops }, opts);

  const p1 = handleSync(store, { deviceId: 'devicebb', cursor: 0 }, opts);
  assert.equal(p1.ops.length, 3);
  assert.equal(p1.hasMore, true);
  const p2 = handleSync(store, { deviceId: 'devicebb', cursor: p1.cursor }, opts);
  assert.deepEqual([...p1.ops, ...p2.ops].map((o) => o.id), ops.map((o) => o.id));
  assert.equal(p2.hasMore, false);
  const p3 = handleSync(store, { deviceId: 'devicebb', cursor: p2.cursor }, opts);
  assert.deepEqual(p3.ops, []);
  assert.equal(p3.cursor, p2.cursor);
});

test('ops from another device, a future clock, or with a bad shape are rejected', () => {
  const store = openStore(':memory:');
  const res = handleSync(
    store,
    {
      deviceId: 'deviceaa',
      ops: [
        adjust('devicebb', 1),
        { ...adjust('deviceaa', 2), id: stamp('deviceaa', 2, NOW + 3_600_000) },
        adjust('deviceaa', 3, { delta: 'lots' }),
        adjust('deviceaa.t1', 4),
        { nonsense: true },
      ],
    },
    opts,
  );
  assert.deepEqual(res.accepted, [stamp('deviceaa.t1', 4)], 'a tab replica of the device is fine');
  assert.equal(res.rejected.length, 3);
  assert.match(res.rejected[0].reason, /not minted by this device/);
  assert.match(res.rejected[1].reason, /60 min ahead/);
  assert.match(res.rejected[2].reason, /bad delta/);
});

test('request shape is validated', () => {
  const store = openStore(':memory:');
  for (const body of [null, {}, { deviceId: 'UPPER' }, { deviceId: 'deviceaa', cursor: -1 }, { deviceId: 'deviceaa', ops: {} }]) {
    assert.throws(() => handleSync(store, body, opts), RequestError);
  }
  const many = Array.from({ length: 501 }, (_, n) => adjust('deviceaa', n));
  assert.throws(() => handleSync(store, { deviceId: 'deviceaa', ops: many }, opts), /at most 500/);
});

test('a cursor from another epoch restarts from zero', () => {
  const store = openStore(':memory:');
  handleSync(store, { deviceId: 'deviceaa', ops: [adjust('deviceaa', 1), adjust('deviceaa', 2)] }, opts);
  const res = handleSync(store, { deviceId: 'devicebb', epoch: 'old-epoch', cursor: 99 }, opts);
  assert.equal(res.ops.length, 2);
  // same epoch, cursor beyond the head: nothing to send, cursor clamps to head
  const same = handleSync(store, { deviceId: 'devicebb', epoch: store.epoch, cursor: 99 }, opts);
  assert.equal(same.cursor, 2);
});

test('the store keeps its epoch and data across reopen, and rolls back failed transactions', async () => {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const dir = mkdtempSync(join(tmpdir(), 'kade-'));
  try {
    const path = join(dir, 'nested', 'kade.db');
    const a = openStore(path);
    handleSync(a, { deviceId: 'deviceaa', ops: [adjust('deviceaa', 1)] }, opts);
    const epoch = a.epoch;
    assert.throws(() =>
      a.transaction(() => {
        a.insertOp(adjust('deviceaa', 2), 'deviceaa', NOW);
        throw new Error('boom');
      }),
    );
    a.close();
    const b = openStore(path);
    assert.equal(b.epoch, epoch);
    assert.equal(b.opCount(), 1);
    b.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
