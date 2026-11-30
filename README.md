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
| `@clientdb/prisma` | Prisma integration: a generator for the datamodel, `fromPrisma` (typed schema from schema.prisma), storage on Prisma-managed tables, `prismaExecutor` for `engine.track` |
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

## Prisma

schema.prisma stays the source of truth: clientdb reads models, fields, nullability, defaults, ids and relations from it, and the app's tables stay Prisma's.

```prisma
generator clientdb {
  provider = "clientdb-prisma"
  output   = "../src/generated/clientdb"
}
// + the engine tables, printed by `npx clientdb-prisma models`; then `prisma migrate dev`
```

```ts
import { datamodel } from "./generated/clientdb";
export const schema = fromPrisma(datamodel, {
  exclude: ["Session", "Account", "Verification"], // never synced
  omit: { TeamInvite: ["tokenHash"] },             // secret columns
  owned: ["UploadFile.upload"],                     // children that live and die with their parent
});
export const permissions = definePermissions(schema, { viewer: "user" }, (p) => ({ /* rules, in TypeScript */ }));
const engine = createEngine({ schema, permissions, pool, tables: prismaTables(datamodel, schema) });
await engine.migrate(); // adopts existing rows; never runs DDL on Prisma's tables

// Writes the app makes with Prisma Client sync when tracked in the same transaction:
await prisma.$transaction(async (tx) => {
  const upload = await tx.upload.create({ data });
  await engine.track(prismaExecutor(tx), [{ model: "upload", id: upload.id }]);
});
```

Composite or non-`id` primary keys get a derived `id` (key fields joined with `|`). `BigInt` columns sync as numbers, `DateTime` as epoch milliseconds, `Decimal` as strings and lists as arrays. Rows that Postgres deletes by cascade, or whose foreign keys it sets to NULL, are found and synced when the parent's delete is tracked. The Prisma test fixture is ShareKit's real schema (`packages/prisma/test/sharekit`).

## Development

```bash
pnpm install
pnpm typecheck
pnpm test          # server tests need Postgres: CLIENTDB_TEST_PG=postgres://… (skipped when unset)
pnpm bench         # client benchmarks; compare with bench/baseline/legacy-core.results.ndjson
pnpm --filter @clientdb/prisma generate  # Prisma fixture client + datamodel (needed by typecheck, prisma tests, bench:prisma)
pnpm bench:server  # server benchmarks (Postgres)
pnpm bench:prisma  # ShareKit schema: engine-owned tables vs Prisma-managed tables
```
