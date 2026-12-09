// OpStore on IndexedDB. Ops are kept as { id, op, pending: 0|1 } with an index
// on [pending, id], so "oldest pending ops" is an ordered key-range read.

const DB_NAME = 'kade';
const VERSION = 1;

const req = (r) =>
  new Promise((resolve, reject) => {
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });

const done = (tx) =>
  new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error ?? new Error('transaction aborted'));
  });

function open() {
  const r = indexedDB.open(DB_NAME, VERSION);
  r.onupgradeneeded = () => {
    const db = r.result;
    const ops = db.createObjectStore('ops', { keyPath: 'id' });
    ops.createIndex('pending', ['pending', 'id']);
    db.createObjectStore('meta');
  };
  return req(r);
}

export async function openIdbStore() {
  const db = await open();
  // Ask the browser not to evict our data under storage pressure: this is the
  // only copy of sales made offline.
  navigator.storage?.persist?.().catch(() => {});

  const pendingRange = IDBKeyRange.bound([1, ''], [1, '￿']);

  return {
    async getMeta() {
      return (await req(db.transaction('meta').objectStore('meta').get('sync'))) ?? null;
    },
    async setMeta(meta) {
      const tx = db.transaction('meta', 'readwrite');
      tx.objectStore('meta').put(meta, 'sync');
      await done(tx);
    },
    async putOps(entries) {
      const tx = db.transaction('ops', 'readwrite');
      const store = tx.objectStore('ops');
      for (const { op, pending } of entries) {
        const r = store.add({ id: op.id, op, pending: pending ? 1 : 0 });
        // Already have it: keep the existing record and its pending flag.
        r.onerror = (e) => {
          if (r.error?.name === 'ConstraintError') {
            e.preventDefault();
            e.stopPropagation();
          }
        };
      }
      await done(tx);
    },
    async getAllOps() {
      const rows = await req(db.transaction('ops').objectStore('ops').getAll());
      return rows.map((r) => r.op);
    },
    async getPendingOps(limit) {
      const index = db.transaction('ops').objectStore('ops').index('pending');
      const rows = await req(index.getAll(pendingRange, limit));
      return rows.map((r) => r.op);
    },
    async countPending() {
      return req(db.transaction('ops').objectStore('ops').index('pending').count(pendingRange));
    },
    markSynced: (ids) => setPending(ids, 0),
    markPending: (ids) => setPending(ids, 1),
    async deleteOps(ids) {
      const tx = db.transaction('ops', 'readwrite');
      for (const id of ids) tx.objectStore('ops').delete(id);
      await done(tx);
    },
  };

  async function setPending(ids, pending) {
    if (!ids.length) return;
    const tx = db.transaction('ops', 'readwrite');
    const store = tx.objectStore('ops');
    for (const id of ids) {
      const r = store.get(id);
      r.onsuccess = () => {
        if (r.result && r.result.pending !== pending) store.put({ ...r.result, pending });
      };
    }
    await done(tx);
  }
}
