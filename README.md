# clientdb v2 (work in progress)

A type-safe sync engine. The client store is fast and reactive; the server engine derives
permission-aware sync deltas from a single typed permissions definition. The design is in the
project design doc (`sync-engine-design.md`).

## Packages

| Package | Purpose |
|---|---|
| `@clientdb/schema` | Models, type-safe relation edges, schema metadata, hashes, snapshots and diffs |
| `@clientdb/client` | In-memory store: runtime-generated entity classes, indexes, live collections, mutations, undo, archive/delete |
| `@clientdb/mobx` | Reactivity adapter that makes every client surface MobX-observable (`mobx` is a peer dependency) |
| `@clientdb/react` | `useLive` hooks for the default reactivity |
| `@clientdb/server` | Permission compiler, routing, outbox sequencer, sync endpoints (Postgres): Node HTTP + WebSocket server, fetch-standard handler, Next.js App Router plug-in (`@clientdb/server/next`) |
| `@clientdb/fixtures` | Shared test schemas: the agency validation domain and the issues example |

## Socket-free / serverless (Next.js)

```ts
// app/api/sync/[...path]/route.ts
export const runtime = "nodejs"; // Postgres needs TCP
export const { GET, POST } = clientdbHandler(engine, { auth: async (req) => ({ tenantId, viewerId }) });

// client
const sync = createSyncClient({ schema, url: "/api/sync", realtime: false, storage, syncOnFocus: true });
await sync.sync(); // pushes pending writes and pulls changes in one request
```

No long-running process is needed: pushes and pulls sequence the log inline, and concurrent invocations are safe. The WebSocket channel (`realtime: true`, `createSyncServer`) stays optional.

## Development

```bash
pnpm install
pnpm typecheck
pnpm test          # server tests need Postgres: CLIENTDB_TEST_PG=postgres://… (skipped when unset)
pnpm bench         # client benchmarks; compare with bench/baseline/legacy-core.results.ndjson
```
