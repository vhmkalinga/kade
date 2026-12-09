import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Clock, ClockError, compareStamps, formatStamp, isStamp, parseStamp } from '../src/hlc.js';

test('stamps round-trip and sort as strings in clock order', () => {
  const a = formatStamp({ wall: 1700000000000, counter: 2, node: 'devaaaa' });
  const b = formatStamp({ wall: 1700000000000, counter: 10, node: 'devaaaa' });
  const c = formatStamp({ wall: 1700000000001, counter: 0, node: 'aaaa' });
  assert.deepEqual(parseStamp(a), { wall: 1700000000000, counter: 2, node: 'devaaaa' });
  assert.deepEqual([c, b, a].sort(), [a, b, c]);
  assert.equal(compareStamps(a, b), -1);
  assert.equal(compareStamps(b, a), 1);
  assert.equal(compareStamps(a, a), 0);
  assert.ok(isStamp(a));
  assert.ok(!isStamp('nope'));
  assert.throws(() => parseStamp('1:2:x'), ClockError);
  assert.throws(() => parseStamp(42), ClockError);
});

test('tick is strictly increasing even when wall time stands still or goes back', () => {
  let now = 1000;
  const clock = new Clock('node1', { now: () => now });
  const s1 = clock.tick();
  const s2 = clock.tick();
  now = 500; // the device clock was set back
  const s3 = clock.tick();
  now = 2000;
  const s4 = clock.tick();
  assert.ok(s1 < s2 && s2 < s3 && s3 < s4, [s1, s2, s3, s4].join('\n'));
  assert.equal(parseStamp(s3).wall, 1000);
  assert.equal(parseStamp(s4).counter, 0);
});

test('receive moves the clock past a remote stamp', () => {
  const now = 1000;
  const clock = new Clock('local', { now: () => now });
  clock.tick();
  const remote = formatStamp({ wall: 5000, counter: 7, node: 'remote' });
  clock.receive(remote);
  assert.ok(clock.tick() > remote);

  // remote and local at the same wall: counter goes past both
  const c2 = new Clock('locl', { now: () => 0, last: formatStamp({ wall: 9, counter: 3, node: 'locl' }) });
  c2.receive(formatStamp({ wall: 9, counter: 5, node: 'other' }));
  assert.equal(c2.counter, 6);
  // local ahead of remote
  c2.receive(formatStamp({ wall: 1, counter: 50, node: 'other' }));
  assert.equal(c2.counter, 7);
  // physical time ahead of both
  const c3 = new Clock('locl', { now: () => 100 });
  c3.receive(formatStamp({ wall: 10, counter: 3, node: 'other' }));
  assert.equal(c3.wall, 100);
  assert.equal(c3.counter, 0);
});

test('receive refuses stamps too far in the future', () => {
  const clock = new Clock('local', { now: () => 0, maxDriftMs: 1000 });
  assert.throws(() => clock.receive(formatStamp({ wall: 5000, counter: 0, node: 'evil' })), ClockError);
});

test('clock restores from a snapshot and rejects bad input', () => {
  const a = new Clock('node1', { now: () => 10 });
  a.tick();
  a.tick();
  const b = new Clock('node1', { now: () => 0, last: a.snapshot() });
  assert.ok(b.tick() > a.snapshot());
  assert.throws(() => new Clock('BAD ID'), ClockError);
  const c = new Clock('node1', { now: () => 0, last: formatStamp({ wall: 0, counter: 99999, node: 'node1' }) });
  assert.throws(() => c.tick(), /overflow/);
});
