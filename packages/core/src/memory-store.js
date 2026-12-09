// In-memory OpStore. Used by tests and simulations; the browser uses IndexedDB.

export class MemoryStore {
  constructor() {
    this.meta = null;
    /** @type {Map<string, {op: object, pending: boolean}>} */
    this.ops = new Map();
  }
  async getMeta() {
    return this.meta && structuredClone(this.meta);
  }
  async setMeta(meta) {
    this.meta = structuredClone(meta);
  }
  async putOps(entries) {
    for (const e of entries) if (!this.ops.has(e.op.id)) this.ops.set(e.op.id, structuredClone(e));
  }
  async getAllOps() {
    return [...this.ops.values()].map((e) => structuredClone(e.op));
  }
  async getPendingOps(limit) {
    return [...this.ops.values()]
      .filter((e) => e.pending)
      .map((e) => structuredClone(e.op))
      .sort((a, b) => (a.id < b.id ? -1 : 1))
      .slice(0, limit);
  }
  async countPending() {
    let n = 0;
    for (const e of this.ops.values()) if (e.pending) n++;
    return n;
  }
  async markSynced(ids) {
    for (const id of ids) {
      const e = this.ops.get(id);
      if (e) e.pending = false;
    }
  }
  async markPending(ids) {
    for (const id of ids) {
      const e = this.ops.get(id);
      if (e) e.pending = true;
    }
  }
  async deleteOps(ids) {
    for (const id of ids) this.ops.delete(id);
  }
}
