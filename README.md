# Kade

An offline-first till and stock book for small shops, with its own sync engine.

Every device keeps selling when the connection drops. When it comes back,
devices merge their work automatically: concurrent sales of the same stock
both count, price edits made on two devices at once are flagged for a decision
instead of being silently lost, and a stock count taken offline does not erase
sales made elsewhere in the meantime.

```mermaid
flowchart LR
  subgraph Device["Each device (browser / installed PWA)"]
    UI[React UI] -->|commands| C[SyncClient]
    C -->|ops, pending| IDB[(IndexedDB op log)]
    C -->|fold| S[CRDT state]
    S --> UI
  end
  C <-->|"POST /v1/sync: push pending, pull since cursor"| R[Node sync relay]
  R --> DB[(SQLite append-only log)]
```

## What is inside

| Area | Implementation | Where |
| --- | --- | --- |
| Hybrid logical clock | Totally ordered, string-comparable stamps that respect causality, plus correction for a wrong device clock | [hlc.js](packages/core/src/hlc.js) |
| CRDT state | Last-writer-wins registers with conflict detection, a stock counter, grow-only sales and voids | [state.js](packages/core/src/state.js) |
| Domain commands | A stock count is stored as a delta; conflicts are resolved with an op that has seen both sides | [commands.js](packages/core/src/commands.js) |
| Sync client | Optimistic local commits, single-flight push and pull, backoff, rejection handling, epoch recovery | [sync-client.js](packages/core/src/sync-client.js) |
| Server | Validated idempotent inserts, cursor paging, clock-drift limit, device tracking | [sync.js](server/src/sync.js), [store.js](server/src/store.js) |
| Browser storage | IndexedDB adapter, Web Locks and BroadcastChannel for multiple tabs, service-worker app shell | [web/src](web/src) |
| Tests | Randomized convergence simulations over a lossy network, HTTP end-to-end tests, coverage-gated | [server/test](server/test), [packages/core/test](packages/core/test) |

How it works and why is in [docs/sync-design.md](docs/sync-design.md).

## Run it

Needs Node.js 22.13 or newer and pnpm.

```bash
pnpm install
```

```bash
pnpm build
```

```bash
SYNC_TOKEN="$(openssl rand -hex 24)" PRINT_PAIRING_LINK=1 pnpm start
```

Open the pairing link the server prints (`http://localhost:8787/#pair=…`). To
try two devices on one computer, also open it on `127.0.0.1` instead of
`localhost`: a different origin gets its own database. Tick *Simulate no
connection* on the Sync tab of both, sell the same product on each, change a
price on each, then untick it.

For development with hot reload, run these in two terminals:

```bash
pnpm dev:server
```

```bash
pnpm dev:web
```

## Test it

```bash
pnpm test
```

This runs 40 tests: the clock, the merge rules, server validation, HTTP end to
end, and eight randomized multi-device simulations. They have to converge while
a quarter of requests and responses are dropped. Coverage must stay at or above
90% of lines and 80% of branches.

## Configuration

| Variable | Default | Meaning |
| --- | --- | --- |
| `SYNC_TOKEN` | required, at least 16 characters | Shared secret for the shop's devices |
| `PORT` | `8787` | HTTP port |
| `DB_PATH` | `data/kade.db` | SQLite file |
| `MAX_CLOCK_DRIFT_MS` | `600000` | Ops stamped further ahead of the server than this are refused |
| `WEB_DIR` | `web/dist` if built | Static app to serve |
| `PRINT_PAIRING_LINK` | unset | `1` prints a link that pairs a browser with the server |
