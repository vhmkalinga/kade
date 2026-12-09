// One sync round: accept a device's pending ops, then return a page of ops it
// has not seen. Push and pull share one request so a flaky connection needs a
// single successful round trip to make progress in both directions.

import { ClockError, OpError, parseStamp, validateOp } from '@kade/core';

export class RequestError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

const DEVICE_RE = /^[a-z0-9]{8,40}$/;
export const MAX_PUSH = 500;

/**
 * @param {ReturnType<import('./store.js').openStore>} store
 * @param {any} body
 * @param {{ now: number, maxDriftMs: number, pageSize: number }} opts
 */
export function handleSync(store, body, { now, maxDriftMs, pageSize }) {
  if (!body || typeof body !== 'object') throw new RequestError('body must be a JSON object');
  const { deviceId, ops = [] } = body;
  let { cursor = 0 } = body;
  if (typeof deviceId !== 'string' || !DEVICE_RE.test(deviceId)) throw new RequestError('bad deviceId');
  if (!Number.isSafeInteger(cursor) || cursor < 0) throw new RequestError('bad cursor');
  if (!Array.isArray(ops) || ops.length > MAX_PUSH) throw new RequestError(`ops must be an array of at most ${MAX_PUSH}`);

  // A cursor from another epoch points into a different log; start over.
  if (body.epoch && body.epoch !== store.epoch) cursor = 0;

  const accepted = [];
  const rejected = [];

  return store.transaction(() => {
    let inserted = 0;
    for (const op of ops) {
      const id = typeof op?.id === 'string' ? op.id : null;
      try {
        validateOp(op);
        const stamp = parseStamp(op.id);
        if (stamp.node !== deviceId && !stamp.node.startsWith(`${deviceId}.`)) {
          throw new OpError('stamp was not minted by this device');
        }
        if (stamp.wall - now > maxDriftMs) {
          throw new OpError(`device clock is ${Math.round((stamp.wall - now) / 60000)} min ahead of the server`);
        }
      } catch (err) {
        if (!(err instanceof OpError || err instanceof ClockError)) throw err;
        if (id) rejected.push({ id, reason: err.message });
        continue;
      }
      // A duplicate (a retry after a lost response) is accepted again: the
      // device only needs to know the server has it.
      if (store.insertOp(op, deviceId, now)) inserted++;
      accepted.push(op.id);
    }

    const rows = store.page(cursor, pageSize + 1);
    const hasMore = rows.length > pageSize;
    const page = hasMore ? rows.slice(0, pageSize) : rows;
    const next = page.length ? page.at(-1).seq : Math.max(0, Math.min(cursor, store.maxSeq()));
    // The device's own ops come back through its local store, not the wire.
    const out = page.filter((r) => r.device !== deviceId).map((r) => JSON.parse(r.body));

    store.touchDevice(deviceId, now, next, inserted);
    return { epoch: store.epoch, accepted, rejected, ops: out, cursor: next, hasMore, serverTime: now };
  });
}
