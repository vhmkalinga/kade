// The replica: owns the local op log (through a storage adapter), the clock and
// the materialized state, and runs the push/pull loop against the server.
//
// Writes never wait for the network. A command is stamped, persisted as
// "pending" and applied to local state at once; sync later pushes pending ops
// and pulls everything other devices wrote since the last cursor.

import { Clock } from './hlc.js';
import { randomId, validateOp } from './ops.js';
import { applyOp, buildState } from './state.js';

export class NetworkError extends Error {}
export class AuthError extends Error {}

const BATCH = 500;
const MAX_ROUNDS = 50;

/**
 * @typedef {object} OpStore
 * @property {() => Promise<object|null>} getMeta
 * @property {(meta: object) => Promise<void>} setMeta
 * @property {(entries: Array<{op: object, pending: boolean}>) => Promise<void>} putOps  insert, keep existing
 * @property {() => Promise<object[]>} getAllOps
 * @property {(limit: number) => Promise<object[]>} getPendingOps  oldest first
 * @property {() => Promise<number>} countPending
 * @property {(ids: string[]) => Promise<void>} markSynced
 * @property {(ids: string[]) => Promise<void>} markPending
 * @property {(ids: string[]) => Promise<void>} deleteOps
 *
 * @typedef {object} Transport
 * @property {(req: {deviceId: string, cursor: number, ops: object[]}) => Promise<{
 *   accepted: string[], rejected: Array<{id: string, reason: string}>,
 *   ops: object[], cursor: number, hasMore: boolean, serverTime: number }>} sync
 */

export class SyncClient {
  /**
   * @param {{ store: OpStore, transport?: Transport|null, now?: () => number,
   *   withLock?: <T>(fn: () => Promise<T>) => Promise<T>, onLocalChange?: () => void }} opts
   */
  constructor({ store, transport = null, now = () => Date.now(), withLock = (fn) => fn(), onLocalChange = () => {} }) {
    this.store = store;
    this.transport = transport;
    this.now = now;
    this.withLock = withLock;
    this.onLocalChange = onLocalChange;
    this.listeners = new Set();
    this.syncing = null;
    this.timer = null;
    this.interval = null;
    this.failures = 0;
    this.status = { phase: transport ? 'idle' : 'unconfigured', pending: 0, lastSyncAt: null, error: null, rejected: [] };
    this.snapshot = null;
  }

  async open() {
    let meta = await this.store.getMeta();
    if (!meta) {
      meta = { deviceId: randomId(8), cursor: 0, clock: null, clockOffsetMs: 0 };
      await this.store.setMeta(meta);
    }
    this.meta = meta;
    // Per-instance replica id: two tabs of one device never mint the same stamp.
    this.replica = `${meta.deviceId}.${randomId(2)}`;
    await this.reload();
    return this;
  }

  get deviceId() {
    return this.meta.deviceId;
  }

  /** Rebuild state from the store, e.g. after another tab wrote to it. */
  async reload() {
    this.meta = (await this.store.getMeta()) ?? this.meta;
    const ops = await this.store.getAllOps();
    this.state = buildState(ops);
    let last = this.meta.clock;
    if (this.clock) {
      const own = this.clock.snapshot();
      if (!last || own > last) last = own;
    }
    for (const op of ops) if (!last || op.id > last) last = op.id;
    this.clock = new Clock(this.replica, { now: () => this.now() + (this.meta.clockOffsetMs ?? 0), last });
    this.#setStatus({ pending: await this.store.countPending() });
  }

  // ---- reading ---------------------------------------------------------------

  subscribe = (fn) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };

  getSnapshot = () => {
    this.snapshot ??= { state: this.state, status: this.status, deviceId: this.meta.deviceId };
    return this.snapshot;
  };

  #emit() {
    this.snapshot = null;
    for (const fn of this.listeners) fn();
  }

  #setStatus(patch) {
    this.status = { ...this.status, ...patch };
    this.#emit();
  }

  // ---- writing ---------------------------------------------------------------

  /**
   * Run a command from commands.js against current state and commit its ops.
   * @template {any[]} A
   * @param {(state: any, ...args: A) => object[]} command
   * @param {A} args
   */
  async commit(command, ...args) {
    const bodies = command(this.state, ...args);
    if (bodies.length === 0) return [];
    const ops = bodies.map((body) => validateOp({ id: this.clock.tick(), ...body }));
    await this.store.putOps(ops.map((op) => ({ op, pending: true })));
    for (const op of ops) applyOp(this.state, op);
    await this.#saveMeta({ clock: this.clock.snapshot() });
    this.#setStatus({ pending: this.status.pending + ops.length });
    this.onLocalChange();
    this.scheduleSync();
    return ops;
  }

  #isOwn(stamp) {
    const node = stamp.slice(stamp.lastIndexOf(':') + 1);
    return node === this.meta.deviceId || node.startsWith(`${this.meta.deviceId}.`);
  }

  async #saveMeta(patch) {
    this.meta = { ...this.meta, ...patch };
    await this.store.setMeta(this.meta);
  }

  // ---- syncing ---------------------------------------------------------------

  setTransport(transport) {
    this.transport = transport;
    this.failures = 0;
    this.#setStatus({ phase: transport ? 'idle' : 'unconfigured', error: null });
    if (transport) this.scheduleSync(0);
  }

  /** Single-flight: concurrent callers share one run. */
  sync() {
    if (!this.transport) return Promise.resolve(this.status);
    this.syncing ??= this.withLock(() => this.#run()).finally(() => {
      this.syncing = null;
    });
    return this.syncing;
  }

  async #run() {
    this.#setStatus({ phase: 'syncing', error: null });
    try {
      // Another tab may have pulled since we last looked; catch up first.
      const stored = await this.store.getMeta();
      if (stored && stored.cursor !== this.meta.cursor) await this.reload();

      let changed = false;
      for (let round = 0; round < MAX_ROUNDS; round++) {
        const pending = await this.store.getPendingOps(BATCH);
        const sentAt = this.now();
        const res = await this.transport.sync({
          deviceId: this.meta.deviceId,
          epoch: this.meta.epoch ?? null,
          cursor: this.meta.cursor,
          ops: pending,
        });
        const receivedAt = this.now();

        if (this.meta.epoch && res.epoch !== this.meta.epoch) {
          // The server's log was replaced (restored from an old backup, or a new
          // server). Start reading from the beginning and push this device's own
          // history again; inserts are idempotent, so nothing is duplicated.
          const mine = (await this.store.getAllOps()).filter((op) => this.#isOwn(op.id)).map((op) => op.id);
          await this.store.markPending(mine);
          await this.#saveMeta({ epoch: res.epoch, cursor: 0 });
          continue;
        }

        await this.store.markSynced(res.accepted);
        let rebuild = false;
        if (res.rejected.length) {
          // The server refused these for good (e.g. a clock far in the future).
          // Drop them and rebuild, so local state matches what others will see.
          await this.store.deleteOps(res.rejected.map((r) => r.id));
          this.#setStatus({ rejected: [...this.status.rejected, ...res.rejected].slice(-20) });
          rebuild = true;
        }

        const incoming = [];
        for (const op of res.ops) {
          if (this.state.seen.has(op.id)) continue;
          try {
            validateOp(op);
          } catch {
            continue; // never let one bad op wedge the replica
          }
          incoming.push(op);
        }
        if (incoming.length) {
          await this.store.putOps(incoming.map((op) => ({ op, pending: false })));
          for (const op of incoming) {
            applyOp(this.state, op);
            try {
              this.clock.receive(op.id);
            } catch {
              // a remote stamp far ahead is still applied; we just don't adopt its clock
            }
          }
          changed = true;
        }

        // NTP-style offset estimate, so a phone whose clock reset after a flat
        // battery stops stamping sales with the wrong day once it syncs.
        const offset = Math.round(res.serverTime - (sentAt + receivedAt) / 2);
        await this.#saveMeta({ epoch: res.epoch, cursor: res.cursor, clock: this.clock.snapshot(), clockOffsetMs: offset });
        if (rebuild) {
          // The usual cause is a clock set in the future. Forget the clock's
          // high-water mark so it restarts from the ops we kept plus the
          // server-corrected time, instead of staying in the future.
          this.clock = null;
          await this.#saveMeta({ clock: null });
          await this.reload();
        }

        if (!res.hasMore && pending.length < BATCH) break;
      }
      this.failures = 0;
      this.#setStatus({ phase: 'idle', lastSyncAt: this.now(), pending: await this.store.countPending() });
      if (changed) this.onLocalChange();
    } catch (err) {
      this.failures += 1;
      if (err instanceof AuthError) {
        this.#setStatus({ phase: 'unauthorized', error: err.message });
      } else {
        this.#setStatus({ phase: err instanceof NetworkError ? 'offline' : 'error', error: err.message });
        this.scheduleSync(Math.min(60_000, 1000 * 2 ** Math.min(this.failures, 6)));
      }
    }
    return this.status;
  }

  /** Debounced sync, so a burst of sales goes out in one request. */
  scheduleSync(delayMs = 400) {
    if (!this.transport || this.status.phase === 'unauthorized') return;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.sync(), delayMs);
  }

  start(intervalMs = 20_000) {
    this.stop();
    this.interval = setInterval(() => this.sync(), intervalMs);
    this.scheduleSync(0);
  }

  stop() {
    clearTimeout(this.timer);
    clearInterval(this.interval);
  }
}
