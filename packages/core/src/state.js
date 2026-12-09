// Materialized shop state, derived from a set of ops.
//
// applyOp is idempotent (an op id is applied at most once) and the result does
// not depend on the order ops arrive in. Those two properties are what make
// "send everything you have, in any order, as many times as you like" a correct
// sync protocol, and test/convergence.test.js checks them under random schedules.

import { parseStamp } from './hlc.js';

export function createState() {
  return {
    seen: new Set(),
    /** @type {Map<string, Map<string, Array<{stamp:string, value:any, prev:string|null}>>>} */
    registers: new Map(),
    /** @type {Map<string, number>} */
    stock: new Map(),
    /** @type {Map<string, Array<{id:string, delta:number, reason:string}>>} */
    movements: new Map(),
    /** @type {Map<string, any>} */
    sales: new Map(),
    /** @type {Map<string, {id:string, reason:string}>} */
    voids: new Map(),
  };
}

const addStock = (state, productId, delta) =>
  state.stock.set(productId, (state.stock.get(productId) ?? 0) + delta);

const pushMovement = (state, productId, m) => {
  const list = state.movements.get(productId) ?? [];
  list.push(m);
  state.movements.set(productId, list);
};

/** Apply one validated op. Returns false if it was already applied. */
export function applyOp(state, op) {
  if (state.seen.has(op.id)) return false;
  state.seen.add(op.id);

  switch (op.type) {
    case 'product.set': {
      let fields = state.registers.get(op.productId);
      if (!fields) state.registers.set(op.productId, (fields = new Map()));
      const writes = fields.get(op.field) ?? [];
      writes.push({ stamp: op.id, value: op.value, prev: op.prev });
      fields.set(op.field, writes);
      break;
    }
    case 'stock.adjust':
      addStock(state, op.productId, op.delta);
      pushMovement(state, op.productId, { id: op.id, delta: op.delta, reason: op.reason });
      break;
    case 'sale.record': {
      const voided = state.voids.has(op.id);
      state.sales.set(op.id, { id: op.id, lines: op.lines, totalCents: op.totalCents });
      if (!voided) for (const l of op.lines) addStock(state, l.productId, -l.qty);
      break;
    }
    case 'sale.void': {
      const existing = state.voids.get(op.saleId);
      if (existing) {
        // Two devices voided the same sale while apart. Stock moves back only
        // once; which void "counts" must not depend on arrival order, so the
        // earliest stamp is the one recorded.
        if (op.id < existing.id) state.voids.set(op.saleId, { id: op.id, reason: op.reason });
        break;
      }
      state.voids.set(op.saleId, { id: op.id, reason: op.reason });
      const sale = state.sales.get(op.saleId);
      if (sale) for (const l of sale.lines) addStock(state, l.productId, l.qty);
      break;
    }
    default:
      throw new Error(`unknown op type ${op.type}`);
  }
  return true;
}

export function buildState(ops) {
  const state = createState();
  for (const op of ops) applyOp(state, op);
  return state;
}

// ---- registers -------------------------------------------------------------

/** a saw b: when a was written, its author's register already held b or later. */
const saw = (a, b) => a.prev !== null && a.prev >= b.stamp;
const concurrent = (a, b) => !saw(a, b) && !saw(b, a);
const sameValue = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/**
 * Resolve a register: the highest stamp wins. Writes that were made without
 * seeing the winner, and hold a different value, are reported as conflicts so a
 * person can check them, instead of being dropped silently.
 */
export function resolveRegister(writes) {
  if (!writes || writes.length === 0) return null;
  let winner = writes[0];
  for (const w of writes) if (w.stamp > winner.stamp) winner = w;
  const lost = writes
    .filter((w) => w !== winner && concurrent(w, winner) && !sameValue(w.value, winner.value))
    .sort((a, b) => (a.stamp < b.stamp ? -1 : 1));
  return { value: winner.value, stamp: winner.stamp, lost };
}

// ---- views -----------------------------------------------------------------

export function productView(state, id) {
  const fields = state.registers.get(id);
  if (!fields) return null;
  const view = { id, stock: state.stock.get(id) ?? 0, stamps: {}, conflicts: [] };
  for (const field of [...fields.keys()].sort()) {
    const r = resolveRegister(fields.get(field));
    view[field] = r.value;
    view.stamps[field] = r.stamp;
    if (r.lost.length) {
      view.conflicts.push({
        field,
        kept: { value: r.value, node: parseStamp(r.stamp).node },
        lost: r.lost.map((w) => ({ value: w.value, node: parseStamp(w.stamp).node, stamp: w.stamp })),
      });
    }
  }
  if (view.name === undefined) return null; // the create op has not arrived yet
  view.deleted = view.deleted === true;
  view.sku ??= '';
  view.unit ??= 'pcs';
  view.priceCents ??= 0;
  return view;
}

export function listProducts(state, { includeDeleted = false } = {}) {
  const out = [];
  for (const id of state.registers.keys()) {
    const p = productView(state, id);
    if (p && (includeDeleted || !p.deleted)) out.push(p);
  }
  return out.sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
}

export function listSales(state) {
  return [...state.sales.values()]
    .map((s) => {
      const t = parseStamp(s.id);
      return { ...s, at: t.wall, node: t.node, voided: state.voids.get(s.id) ?? null };
    })
    .sort((a, b) => (a.id < b.id ? 1 : -1));
}

export function salesSummary(state, from = 0, to = Infinity) {
  let count = 0;
  let totalCents = 0;
  for (const s of listSales(state)) {
    if (s.voided || s.at < from || s.at >= to) continue;
    count += 1;
    totalCents += s.totalCents;
  }
  return { count, totalCents };
}

/** Things a person should look at: lost concurrent edits and oversold stock. */
export function listIssues(state) {
  const issues = [];
  for (const p of listProducts(state, { includeDeleted: true })) {
    for (const c of p.conflicts) issues.push({ kind: 'conflict', product: p, ...c });
    if (!p.deleted && p.stock < 0) issues.push({ kind: 'negative-stock', product: p, stock: p.stock });
  }
  return issues;
}

/** Order-independent fingerprint of everything a user can see. Used by tests. */
export function fingerprint(state) {
  return JSON.stringify({
    products: listProducts(state, { includeDeleted: true }),
    sales: listSales(state),
    movements: [...state.movements.entries()]
      .map(([k, v]) => [k, [...v].sort((a, b) => (a.id < b.id ? -1 : 1))])
      .sort((a, b) => (a[0] < b[0] ? -1 : 1)),
  });
}
