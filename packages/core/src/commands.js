// User intents turned into op bodies (everything but the id, which the client
// stamps). Commands read the replica's current state so that, for example, a
// stock count becomes a delta against what this device believes is on hand.

import { OpError, PRODUCT_FIELDS, randomId } from './ops.js';
import { productView } from './state.js';

function requireProduct(state, productId) {
  const p = productView(state, productId);
  if (!p) throw new OpError(`unknown product ${productId}`);
  return p;
}

const setField = (state, productId, field, value) => {
  const writes = state.registers.get(productId)?.get(field);
  let prev = null;
  for (const w of writes ?? []) if (prev === null || w.stamp > prev) prev = w.stamp;
  return { type: 'product.set', productId, field, value, prev };
};

export function createProduct(state, { name, sku = '', priceCents, unit = 'pcs', initialStock = 0 }) {
  const productId = randomId();
  const ops = [
    setField(state, productId, 'name', name.trim()),
    setField(state, productId, 'sku', sku.trim()),
    setField(state, productId, 'priceCents', priceCents),
    setField(state, productId, 'unit', unit),
  ];
  if (initialStock) ops.push({ type: 'stock.adjust', productId, delta: initialStock, reason: 'initial' });
  return ops;
}

/** Only fields whose value actually changes produce an op. */
export function updateProduct(state, productId, patch) {
  const current = requireProduct(state, productId);
  const ops = [];
  for (const [field, raw] of Object.entries(patch)) {
    if (!Object.hasOwn(PRODUCT_FIELDS, field)) throw new OpError(`unknown field ${field}`);
    const value = typeof raw === 'string' ? raw.trim() : raw;
    if (current[field] !== value) ops.push(setField(state, productId, field, value));
  }
  return ops;
}

export const deleteProduct = (state, productId) => updateProduct(state, productId, { deleted: true });
export const restoreProduct = (state, productId) => updateProduct(state, productId, { deleted: false });

export function adjustStock(state, productId, delta, reason) {
  requireProduct(state, productId);
  if (!delta) return [];
  return [{ type: 'stock.adjust', productId, delta, reason }];
}

/**
 * A count is recorded as the difference from what this device saw, not as an
 * absolute value. Sales made on other devices while the count was offline are
 * then still subtracted, instead of being overwritten by the count.
 */
export function countStock(state, productId, counted) {
  const p = requireProduct(state, productId);
  return adjustStock(state, productId, counted - p.stock, 'count');
}

/** @param {Array<{productId:string, qty:number}>} cart */
export function recordSale(state, cart) {
  const lines = cart
    .filter((l) => l.qty > 0)
    .map(({ productId, qty }) => {
      const p = requireProduct(state, productId);
      return { productId, name: p.name, qty, unitPriceCents: p.priceCents };
    });
  if (lines.length === 0) throw new OpError('empty sale');
  const totalCents = lines.reduce((sum, l) => sum + l.qty * l.unitPriceCents, 0);
  return [{ type: 'sale.record', lines, totalCents }];
}

export function voidSale(state, saleId, reason = '') {
  if (!state.sales.has(saleId)) throw new OpError(`unknown sale ${saleId}`);
  if (state.voids.has(saleId)) return [];
  return [{ type: 'sale.void', saleId, reason }];
}

/**
 * Settle a conflict by writing the chosen value. The new write has seen every
 * earlier write to the field, so it supersedes all of them and the conflict
 * clears on every device once it syncs.
 */
export function resolveConflict(state, productId, field, value) {
  requireProduct(state, productId);
  if (!Object.hasOwn(PRODUCT_FIELDS, field)) throw new OpError(`unknown field ${field}`);
  return [setField(state, productId, field, value)];
}

const DEMO = [
  ['Samba rice 1kg', 'RIC-SMB', 26000, 'pack', 40],
  ['Dhal (mysore) 500g', 'DHL-500', 19500, 'pack', 30],
  ['Coconut', 'COC-001', 12000, 'pcs', 60],
  ['Sugar 1kg', 'SUG-1KG', 24000, 'pack', 25],
  ['Ceylon tea 200g', 'TEA-200', 68000, 'pack', 18],
  ['Milk powder 400g', 'MLK-400', 115000, 'pack', 12],
  ['Bread loaf', 'BRD-450', 18000, 'pcs', 20],
  ['Eggs', 'EGG-001', 5500, 'pcs', 90],
];

/** A starter catalogue so the app can be tried straight away. */
export function seedDemo(state) {
  const ops = [];
  for (const [name, sku, priceCents, unit, initialStock] of DEMO) {
    ops.push(...createProduct(state, { name, sku, priceCents, unit, initialStock }));
  }
  return ops;
}
