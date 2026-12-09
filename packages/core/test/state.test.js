import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Clock } from '../src/hlc.js';
import { OpError, validateOp } from '../src/ops.js';
import * as commands from '../src/commands.js';
import {
  applyOp,
  buildState,
  createState,
  fingerprint,
  listIssues,
  listProducts,
  listSales,
  productView,
  resolveRegister,
  salesSummary,
} from '../src/state.js';

/** A bare replica: state + clock, enough to exercise commands without sync. */
function replica(node, now = () => 1_700_000_000_000) {
  const state = createState();
  const clock = new Clock(node, { now });
  const log = [];
  return {
    state,
    log,
    clock,
    do(command, ...args) {
      const ops = command(state, ...args).map((b) => validateOp({ id: clock.tick(), ...b }));
      for (const op of ops) applyOp(state, op);
      log.push(...ops);
      return ops;
    },
    receive(ops) {
      for (const op of ops) {
        clock.receive(op.id);
        applyOp(state, op);
      }
      log.push(...ops.filter((o) => !log.includes(o)));
    },
  };
}

test('a product is created, edited and listed', () => {
  const r = replica('aaaa');
  r.do(commands.createProduct, { name: ' Rice ', sku: 'R1', priceCents: 25000, unit: 'kg', initialStock: 10 });
  const [p] = listProducts(r.state);
  assert.equal(p.name, 'Rice');
  assert.equal(p.stock, 10);
  r.do(commands.updateProduct, p.id, { priceCents: 26000, name: 'Rice' });
  assert.equal(r.log.length, 6, 'unchanged name writes nothing');
  assert.equal(productView(r.state, p.id).priceCents, 26000);
  r.do(commands.deleteProduct, p.id);
  assert.equal(listProducts(r.state).length, 0);
  assert.equal(listProducts(r.state, { includeDeleted: true }).length, 1);
  r.do(commands.restoreProduct, p.id);
  assert.equal(listProducts(r.state).length, 1);
});

test('concurrent sales of the same stock both count (counter, not last-writer-wins)', () => {
  const a = replica('aaaa');
  a.do(commands.createProduct, { name: 'Tea', priceCents: 500, initialStock: 1 });
  const b = replica('bbbb');
  b.receive(a.log);
  const id = listProducts(a.state)[0].id;

  const sa = a.do(commands.recordSale, [{ productId: id, qty: 1 }]);
  const sb = b.do(commands.recordSale, [{ productId: id, qty: 1 }]);
  a.receive(sb);
  b.receive(sa);

  assert.equal(productView(a.state, id).stock, -1);
  assert.equal(fingerprint(a.state), fingerprint(b.state));
  const issues = listIssues(a.state);
  assert.equal(issues.length, 1);
  assert.equal(issues[0].kind, 'negative-stock');

  // a shelf count on one device fixes it everywhere
  const count = a.do(commands.countStock, id, 0);
  b.receive(count);
  assert.equal(productView(b.state, id).stock, 0);
  assert.equal(listIssues(b.state).length, 0);
});

test('a stock count is a delta, so concurrent sales are not erased', () => {
  const a = replica('aaaa');
  a.do(commands.createProduct, { name: 'Soap', priceCents: 100, initialStock: 20 });
  const b = replica('bbbb');
  b.receive(a.log);
  const id = listProducts(a.state)[0].id;

  const count = a.do(commands.countStock, id, 18); // two went missing
  const sale = b.do(commands.recordSale, [{ productId: id, qty: 3 }]); // meanwhile, a sale
  a.receive(sale);
  b.receive(count);
  assert.equal(productView(a.state, id).stock, 15);
  assert.equal(productView(b.state, id).stock, 15);
  assert.deepEqual(commands.countStock(a.state, id, 15), [], 'counting what is shown writes nothing');
});

test('concurrent edits keep one value and report the other as a conflict', () => {
  let t = 1_700_000_000_000;
  const a = replica('aaaa', () => t);
  a.do(commands.createProduct, { name: 'Dhal', priceCents: 19500 });
  const b = replica('bbbb', () => t);
  b.receive(a.log);
  const id = listProducts(a.state)[0].id;

  t += 1000;
  const ea = a.do(commands.updateProduct, id, { priceCents: 20000 });
  t += 1000;
  const eb = b.do(commands.updateProduct, id, { priceCents: 21000 });
  a.receive(eb);
  b.receive(ea);

  for (const r of [a, b]) {
    const p = productView(r.state, id);
    assert.equal(p.priceCents, 21000, 'later stamp wins');
    assert.equal(p.conflicts.length, 1);
    assert.equal(p.conflicts[0].lost[0].value, 20000);
  }
  assert.equal(fingerprint(a.state), fingerprint(b.state));

  // choosing the losing value resolves the conflict on both
  const fix = a.do(commands.resolveConflict, id, 'priceCents', 20000);
  b.receive(fix);
  for (const r of [a, b]) {
    const p = productView(r.state, id);
    assert.equal(p.priceCents, 20000);
    assert.equal(p.conflicts.length, 0);
  }
});

test('sequential edits from different devices are not conflicts', () => {
  const a = replica('aaaa');
  a.do(commands.createProduct, { name: 'Milk', priceCents: 100 });
  const b = replica('bbbb');
  b.receive(a.log);
  const id = listProducts(a.state)[0].id;
  const e1 = a.do(commands.updateProduct, id, { priceCents: 110 });
  b.receive(e1);
  const e2 = b.do(commands.updateProduct, id, { priceCents: 120 }); // b saw a's edit
  a.receive(e2);
  assert.equal(productView(a.state, id).conflicts.length, 0);
  assert.equal(productView(a.state, id).priceCents, 120);
});

test('voids are idempotent and work when they arrive before the sale', () => {
  const a = replica('aaaa');
  a.do(commands.createProduct, { name: 'Egg', priceCents: 50, initialStock: 10 });
  const id = listProducts(a.state)[0].id;
  const [sale] = a.do(commands.recordSale, [{ productId: id, qty: 4 }]);
  const voidOps = a.do(commands.voidSale, sale.id, 'wrong item');
  assert.deepEqual(commands.voidSale(a.state, sale.id), []);
  assert.equal(productView(a.state, id).stock, 10);

  const b = createState();
  const reversed = [...a.log].reverse();
  for (const op of [...reversed, ...reversed]) applyOp(b, op);
  assert.equal(productView(b, id).stock, 10);
  assert.equal(fingerprint(a.state), fingerprint(b));
  assert.equal(listSales(b)[0].voided.reason, 'wrong item');
  assert.deepEqual(salesSummary(b), { count: 0, totalCents: 0 });

  // a second void op of the same sale (e.g. from another device) changes nothing
  applyOp(b, { ...voidOps[0], id: a.clock.tick() });
  assert.equal(productView(b, id).stock, 10);
});

test('sales summary filters by time and skips voided sales', () => {
  let t = 1_000_000;
  const a = replica('aaaa', () => t);
  a.do(commands.createProduct, { name: 'Bun', priceCents: 80, initialStock: 100 });
  const id = listProducts(a.state)[0].id;
  a.do(commands.recordSale, [{ productId: id, qty: 2 }]);
  t = 2_000_000;
  a.do(commands.recordSale, [{ productId: id, qty: 1 }, { productId: id, qty: 0 }]);
  assert.deepEqual(salesSummary(a.state, 1_500_000), { count: 1, totalCents: 80 });
  assert.deepEqual(salesSummary(a.state), { count: 2, totalCents: 240 });
});

test('commands reject bad input', () => {
  const r = replica('aaaa');
  assert.throws(() => r.do(commands.updateProduct, 'missingproduct', { name: 'x' }), OpError);
  assert.throws(() => r.do(commands.recordSale, []), /empty sale/);
  assert.throws(() => r.do(commands.voidSale, 'nope'), OpError);
  r.do(commands.createProduct, { name: 'Pen', priceCents: 10 });
  const id = listProducts(r.state)[0].id;
  assert.throws(() => r.do(commands.updateProduct, id, { colour: 'red' }), /unknown field/);
  assert.throws(() => r.do(commands.resolveConflict, id, 'colour', 'red'), /unknown field/);
  assert.throws(() => r.do(commands.updateProduct, id, { priceCents: -1 }), OpError);
  assert.deepEqual(commands.adjustStock(r.state, id, 0, 'restock'), []);
  assert.equal(r.do(commands.seedDemo).length > 30, true);
});

test('validateOp rejects malformed ops', () => {
  const id = '001700000000000:00000:aaaa';
  const ok = { id, type: 'stock.adjust', productId: 'abcdefgh', delta: 1, reason: 'restock' };
  assert.equal(validateOp(ok), ok);
  const bad = [
    null,
    [],
    { ...ok, id: 'x' },
    { ...ok, type: 'nope' },
    { ...ok, productId: 'NO' },
    { ...ok, delta: 1.5 },
    { ...ok, reason: 'theft' },
    { id, type: 'product.set', productId: 'abcdefgh', field: 'colour', value: 'x', prev: null },
    { id, type: 'product.set', productId: 'abcdefgh', field: 'name', value: '', prev: null },
    { id, type: 'product.set', productId: 'abcdefgh', field: 'name', value: 'ok', prev: 'x' },
    { id, type: 'product.set', productId: 'abcdefgh', field: 'name', value: 'ok', prev: id },
    { id, type: 'product.set', productId: 'bad', field: 'name', value: 'ok', prev: null },
    { id, type: 'sale.record', lines: [], totalCents: 0 },
    { id, type: 'sale.record', lines: [null], totalCents: 0 },
    { id, type: 'sale.record', lines: [{ productId: 'abcdefgh', name: 1, qty: 1, unitPriceCents: 1 }], totalCents: 1 },
    { id, type: 'sale.record', lines: [{ productId: 'abcdefgh', name: 'a', qty: 0, unitPriceCents: 1 }], totalCents: 0 },
    { id, type: 'sale.record', lines: [{ productId: 'abcdefgh', name: 'a', qty: 1, unitPriceCents: -1 }], totalCents: -1 },
    { id, type: 'sale.record', lines: [{ productId: 'abcdefgh', name: 'a', qty: 2, unitPriceCents: 5 }], totalCents: 5 },
    { id, type: 'sale.void', saleId: 'x', reason: '' },
    { id, type: 'sale.void', saleId: id, reason: '' },
    { id, type: 'sale.void', saleId: '001600000000000:00000:aaaa', reason: 5 },
  ];
  for (const op of bad) assert.throws(() => validateOp(op), OpError, JSON.stringify(op));
});

test('registers and state edge cases', () => {
  assert.equal(resolveRegister([]), null);
  assert.equal(resolveRegister(undefined), null);
  const s = createState();
  // stock for a product whose create op has not arrived yet is held, not shown
  applyOp(s, { id: '001700000000000:00000:aaaa', type: 'stock.adjust', productId: 'abcdefgh', delta: 3, reason: 'restock' });
  assert.equal(listProducts(s).length, 0);
  assert.equal(productView(s, 'zzzzzzzz'), null);
  assert.throws(() => applyOp(s, { id: '001700000000000:00001:aaaa', type: 'bogus' }), /unknown op type/);
  const built = buildState([]);
  assert.equal(built.seen.size, 0);
});

test('two devices voiding the same sale agree on which void is recorded', () => {
  const a = replica('aaaa');
  a.do(commands.createProduct, { name: 'Jam', priceCents: 300, initialStock: 5 });
  const id = listProducts(a.state)[0].id;
  const [sale] = a.do(commands.recordSale, [{ productId: id, qty: 2 }]);
  const b = replica('bbbb');
  b.receive(a.log);
  const va = a.do(commands.voidSale, sale.id, 'from a');
  const vb = b.do(commands.voidSale, sale.id, 'from b');
  a.receive(vb);
  b.receive(va);
  assert.equal(fingerprint(a.state), fingerprint(b.state));
  assert.equal(productView(a.state, id).stock, 5, 'items go back once');
});
