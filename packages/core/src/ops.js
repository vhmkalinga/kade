// Operation schema. Ops are the only thing that crosses the network and the only
// thing persisted; all state is derived from the set of ops a replica holds.
//
//   product.set   { productId, field, value, prev }  last-writer-wins register per field
//   stock.adjust  { productId, delta, reason }       counter: stock is the sum of deltas
//   sale.record   { lines, totalCents }              append-only; saleId is the op id
//   sale.void     { saleId, reason }                 add-only set of voided sales

import { isStamp } from './hlc.js';

export const PRODUCT_FIELDS = Object.freeze({
  name: (v) => typeof v === 'string' && v.trim().length > 0 && v.length <= 120,
  sku: (v) => typeof v === 'string' && v.length <= 64,
  priceCents: (v) => Number.isSafeInteger(v) && v >= 0 && v <= 1e11,
  unit: (v) => typeof v === 'string' && v.length > 0 && v.length <= 16,
  deleted: (v) => typeof v === 'boolean',
});

export const STOCK_REASONS = Object.freeze(['initial', 'restock', 'count', 'damage', 'return']);
export const MAX_SALE_LINES = 200;
const ID_RE = /^[a-z0-9]{8,40}$/;

export class OpError extends Error {}

const isId = (v) => typeof v === 'string' && ID_RE.test(v);
const isQty = (v) => Number.isSafeInteger(v) && v > 0 && v <= 1e6;

/**
 * Throws OpError if `op` is not a well-formed operation. Shared by client and
 * server so neither trusts the other's input.
 */
export function validateOp(op) {
  if (!op || typeof op !== 'object' || Array.isArray(op)) throw new OpError('op must be an object');
  if (!isStamp(op.id)) throw new OpError('op.id must be a clock stamp');
  const fail = (msg) => {
    throw new OpError(`${op.type ?? 'op'} ${op.id}: ${msg}`);
  };
  switch (op.type) {
    case 'product.set': {
      if (!isId(op.productId)) fail('bad productId');
      const check = PRODUCT_FIELDS[op.field];
      if (!Object.hasOwn(PRODUCT_FIELDS, op.field)) fail(`unknown field ${op.field}`);
      if (!check(op.value)) fail(`bad value for ${op.field}`);
      if (op.prev !== null && !isStamp(op.prev)) fail('prev must be a stamp or null');
      if (op.prev !== null && op.prev >= op.id) fail('prev must precede id');
      break;
    }
    case 'stock.adjust':
      if (!isId(op.productId)) fail('bad productId');
      if (!Number.isSafeInteger(op.delta) || Math.abs(op.delta) > 1e6) fail('bad delta');
      if (!STOCK_REASONS.includes(op.reason)) fail('bad reason');
      break;
    case 'sale.record': {
      if (!Array.isArray(op.lines) || op.lines.length === 0 || op.lines.length > MAX_SALE_LINES) fail('bad lines');
      let total = 0;
      for (const l of op.lines) {
        if (!l || !isId(l.productId)) fail('bad line productId');
        if (typeof l.name !== 'string' || l.name.length > 120) fail('bad line name');
        if (!isQty(l.qty)) fail('bad line qty');
        if (!PRODUCT_FIELDS.priceCents(l.unitPriceCents)) fail('bad line price');
        total += l.qty * l.unitPriceCents;
      }
      if (op.totalCents !== total) fail('totalCents does not match lines');
      break;
    }
    case 'sale.void':
      if (!isStamp(op.saleId)) fail('bad saleId');
      if (op.saleId >= op.id) fail('void must come after the sale');
      if (typeof op.reason !== 'string' || op.reason.length > 200) fail('bad reason');
      break;
    default:
      fail('unknown type');
  }
  return op;
}

export function randomId(bytes = 10) {
  const buf = new Uint8Array(bytes);
  globalThis.crypto.getRandomValues(buf);
  return Array.from(buf, (b) => b.toString(36).padStart(2, '0')).join('').slice(0, bytes * 2);
}
