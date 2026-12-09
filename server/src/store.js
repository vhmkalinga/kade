// Durable, append-only op log on SQLite.
//
// The server never interprets ops beyond validation; it orders them. `seq` is
// the order this server first accepted each op, and it is what device cursors
// point into. SQLite has a single writer, so a seq is never visible before a
// smaller one commits, and "read everything after my cursor" cannot skip ops
// (in Postgres a plain sequence would need extra care for exactly that reason).

import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

const MIGRATIONS = [
  `CREATE TABLE ops (
     seq         INTEGER PRIMARY KEY AUTOINCREMENT,
     id          TEXT    NOT NULL UNIQUE,
     device      TEXT    NOT NULL,
     type        TEXT    NOT NULL,
     body        TEXT    NOT NULL,
     received_at INTEGER NOT NULL
   );
   CREATE TABLE devices (
     id         TEXT    PRIMARY KEY,
     first_seen INTEGER NOT NULL,
     last_seen  INTEGER NOT NULL,
     cursor     INTEGER NOT NULL DEFAULT 0,
     pushed     INTEGER NOT NULL DEFAULT 0
   );
   CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);`,
];

export function openStore(path) {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000;');

  const version = db.prepare('PRAGMA user_version').get().user_version;
  for (let v = version; v < MIGRATIONS.length; v++) {
    db.exec('BEGIN');
    db.exec(MIGRATIONS[v]);
    db.exec(`PRAGMA user_version = ${v + 1}`);
    db.exec('COMMIT');
  }

  // The epoch names this log. A restore from backup or a fresh database gets a
  // new one, which tells devices to re-read from zero and re-push their history.
  let epoch = db.prepare("SELECT value FROM meta WHERE key = 'epoch'").get()?.value;
  if (!epoch) {
    epoch = randomUUID();
    db.prepare("INSERT INTO meta (key, value) VALUES ('epoch', ?)").run(epoch);
  }

  const q = {
    insert: db.prepare(
      'INSERT INTO ops (id, device, type, body, received_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT (id) DO NOTHING',
    ),
    page: db.prepare('SELECT seq, device, body FROM ops WHERE seq > ? ORDER BY seq LIMIT ?'),
    maxSeq: db.prepare('SELECT coalesce(max(seq), 0) AS n FROM ops'),
    count: db.prepare('SELECT count(*) AS n FROM ops'),
    touch: db.prepare(`
      INSERT INTO devices (id, first_seen, last_seen, cursor, pushed) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT (id) DO UPDATE SET last_seen = excluded.last_seen, cursor = excluded.cursor,
        pushed = devices.pushed + excluded.pushed`),
    devices: db.prepare('SELECT id, first_seen, last_seen, cursor, pushed FROM devices ORDER BY last_seen DESC'),
  };

  return {
    epoch,
    db,
    /** Run fn in one write transaction. */
    transaction(fn) {
      db.exec('BEGIN IMMEDIATE');
      try {
        const out = fn();
        db.exec('COMMIT');
        return out;
      } catch (err) {
        db.exec('ROLLBACK');
        throw err;
      }
    },
    insertOp(op, device, now) {
      return q.insert.run(op.id, device, op.type, JSON.stringify(op), now).changes === 1;
    },
    /** Up to `limit` rows after `cursor`, in seq order. */
    page(cursor, limit) {
      return q.page.all(cursor, limit);
    },
    maxSeq: () => q.maxSeq.get().n,
    opCount: () => q.count.get().n,
    touchDevice(id, now, cursor, pushed) {
      q.touch.run(id, now, now, cursor, pushed);
    },
    devices: () => q.devices.all(),
    close: () => db.close(),
  };
}
