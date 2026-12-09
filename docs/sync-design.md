# Sync design

Kade is a till and stock book for a small shop with more than one device: a
counter laptop, the owner's phone, a helper's tablet. Any of them can lose its
connection for minutes or days. Each one must keep selling, and when they meet
again every device must show the same stock, the same sales and the same prices,
without a person having to merge anything by hand (unless a real disagreement
needs a decision).

## The model: an op log, not rows

Nothing on a device is edited in place. Every change is an **op**, an immutable
record stamped with a hybrid logical clock (HLC). The state a person sees is a
pure function of the *set* of ops a device holds:

```
state = fold(applyOp, emptyState, ops)    // ops in any order, duplicates allowed
```

`applyOp` is idempotent (an op id is applied once) and its result does not depend
on arrival order. That one property is what the whole protocol rests on: a device
can send everything it has, in any order, as many times as it likes, and two
devices that hold the same set of ops show exactly the same screen.

| Data | Op | Merge rule | Why |
| --- | --- | --- | --- |
| Product name, SKU, price, unit, removed | `product.set` | Last-writer-wins register per field, by HLC stamp | Edits to different fields never collide; a price change and a rename on two devices both survive |
| Stock on hand | `stock.adjust` | Counter: stock is the sum of all deltas | Two offline devices each selling 1 of the last 1 must give −1, not 0. Last-writer-wins would silently lose a sale |
| Sales | `sale.record` | Grow-only set; the sale id is the op id | Sales are facts. They are never edited, only voided |
| Voids | `sale.void` | Grow-only set keyed by sale id. Items go back once. The earliest void is the one recorded | Two devices voiding one sale must not return the items twice |

### Stock counts are deltas

"I counted 18 on the shelf" is stored as `counted − what this device showed`
(−2), not as "stock = 18". If a sale of 3 happened on another device while the
count was offline, an absolute value would erase that sale. The delta keeps it,
and the result is 15 on every device. This is in `commands.countStock`, and a
test covers it.

### Conflicts are shown, not hidden

Each `product.set` carries `prev`, the stamp of the value its author was looking
at. Two writes are **concurrent** when neither author had seen the other's write
(`a.prev < b.stamp` and `b.prev < a.stamp`). The register still picks the higher
stamp so every device agrees on a value. When a concurrent write held a
*different* value, it is reported as a conflict on the Stock screen: "price was
changed on two devices while they were apart. Kept Rs 125, other device had
Rs 130". Choosing either writes a new op that has seen both, which clears the
conflict everywhere. Sequential edits (B changed the price after seeing A's
change) are not conflicts.

Overselling cannot be prevented offline, so it is surfaced too: negative stock
appears under "Needs a look" with a *Count now* action.

## The clock

Stamps are `wall(15 digits):counter(5):node` and compare correctly as plain
strings. The HLC gives every op a unique, totally ordered id that respects
causality: after a device sees an op, everything it writes sorts after it, even
if its own wall clock is behind.

Cheap phones are the real risk. Their clocks reset when the battery goes flat,
and some users set them by hand. Two defences:

* **Offset correction.** Every sync response carries the server's time. The
  client keeps an NTP-style offset and stamps with `Date.now() + offset`, so a
  phone that thinks it is 2001 stamps today's date after its first sync.
* **Drift limit.** The server refuses ops stamped more than 10 minutes (by
  default) ahead of its clock. Otherwise one device set to next year would win
  every last-writer-wins decision for a year. The client drops refused ops, resets its clock's
  high-water mark, rebuilds its state and lists them on the Sync screen.

## The protocol

One endpoint, one round trip, both directions:

```
POST /v1/sync
{ deviceId, epoch, cursor, ops: [...pending, oldest first, ≤500] }
→ { epoch, accepted: [ids], rejected: [{id, reason}], ops: [...], cursor, hasMore, serverTime }
```

* **Push.** The server validates each op with the same `validateOp` as the
  client. It checks that the stamp's node belongs to the device and that its
  clock is within the drift limit, then `INSERT … ON CONFLICT (id) DO NOTHING`.
  A retry after a lost response is acknowledged again without duplicating
  anything.
* **Pull.** The server's `seq` (an autoincrement) is the order it first
  accepted each op. The cursor is the last `seq` a device has seen. SQLite has a
  single writer, so a `seq` can never become visible after a larger one. With a
  Postgres sequence this needs extra care, because concurrent transactions can
  commit out of order and a reader would skip ops. The device's own ops are not
  echoed back. Pages are bounded, and `hasMore` keeps the client looping.
* **Ordering does not matter for correctness.** The cursor only makes the pull
  efficient. The merge rules make any order give the same state.
* **Epochs.** The log has a random epoch id. If the server is restored from an
  old backup, or replaced by an empty one, the epoch changes. Devices then reset
  their cursor to 0 and mark their *own* ops pending again, so the shop's full
  history flows back in from the devices that hold it. This works because the
  pushes are idempotent. The test "after the server loses its data, devices
  re-push their history" covers it.

### On the device

* A command is stamped, validated, written to IndexedDB as pending and applied to
  state **before** any network activity. The till never waits for the server.
* Sync is single-flight and debounced (a burst of sales goes out as one
  request). It runs on change, on an interval, on the `online` event and when
  the tab becomes visible. It backs off exponentially when offline.
* **Several tabs** on one device share IndexedDB. Each tab mints stamps under
  its own replica id (`device.xx`), so two tabs never create the same op id.
  A Web Lock lets only one tab sync at a time. A BroadcastChannel tells the
  other tabs to reload from IndexedDB, and a tab that finds the stored cursor
  moved reloads before it syncs.
* A service worker caches the app shell, so the app opens with no connection.
  `navigator.storage.persist()` asks the browser not to evict the database.

## How it is tested

`server/test/convergence.test.js` runs randomized simulations: 4 devices with
clocks up to ±1 minute wrong, 300 random actions each (create, edit, sell, void,
restock, count, resolve), and syncs at random moments over a network that drops
25% of requests and 25% of *responses after the server committed*. After the
network heals, every device must produce the same fingerprint, the server must
hold exactly the union of ops, and stock must equal movements minus non-voided
sales. Eight seeds run in CI.

These tests found a real bug during development. When two devices voided the
same sale, each kept whichever void reached it first. Stock was right, but the
recorded voids differed. The earliest-stamp rule above is the fix, and a
regression test covers it.

## Limits and next steps

* **Log growth.** Every device replays the full log at start. That is fine for
  the tens of thousands of ops a small shop makes in a year. Beyond that, the
  next step is periodic snapshots: state plus the cursor it covers, with older
  ops archived on the server and an epoch-like signal for devices that fall
  behind the snapshot.
* **Trust.** One shared token per shop, and every paired device is trusted. Per-device
  keys and a revocation list would be the next step for a shop with staff turnover.
* **Unique constraints** (two devices creating the same SKU) cannot be enforced
  offline. They would be detected after sync, like overselling.
