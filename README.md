# clientdb v2

A type-safe sync engine for Postgres apps. Clients hold a fast, reactive, offline-capable copy of exactly the rows they may read. The server derives what each client receives from one typed permissions definition. There are no per-endpoint queries and no hand-written invalidation.

- **Client** (`@clientdb/client`): an in-memory store with typed entities, relations, live collections, optimistic transactions, undo/redo, archive and hard delete, IndexedDB persistence and multi-tab support. It is reactive with built-in signals, or MobX through `@clientdb/mobx`, and React through `@clientdb/react`.
- **Server** (`@clientdb/server`): a permission compiler, routing, a transactional outbox with a sequencer, and the sync endpoints. Clients connect over realtime WebSocket or socket-free HTTP; a Next.js App Router plug-in is included.
- **Spec and core** (`spec/`, `@clientdb/core`): a language-neutral spec, and the client replica as a pure state machine (`Replica`). It covers local transactions, rebase, cascades, undo, and how server input is applied. The JS client and the Swift client (`swift/`) both implement it and pass the same conformance vectors; the server's write rules are checked against the same vectors.
- **Prisma** (`@clientdb/prisma`): derives the schema from schema.prisma, runs on Prisma-managed tables, and syncs writes the app makes with Prisma Client.

Contents: [Architecture](#architecture) · [Core concepts](#core-concepts) · [Install](#install) · [Quickstart: Next.js + Prisma](#quickstart-add-clientdb-to-an-existing-nextjs--prisma-app) · [Schema](#schema-and-relations) · [Prisma](#prisma) · [Permissions](#server-engine-and-permissions) · [Client API](#client-api) · [Sync modes](#sync-modes) · [Persistence](#indexeddb-and-multi-tab) · [Postgres and Neon](#postgres-and-neon) · [Migrations](#migrations) · [Limits](#limits) · [Development](#development)

---

## Architecture

```
 browser tab(s)                                   server (Node / Next.js route handlers)                 Postgres
┌───────────────────────────┐   pull / push (HTTP)   ┌──────────────────────────────────────┐   ┌────────────────────────────┐
│ db.issue.where(…)  (live) │ ─────────────────────▶ │ permissions → compiled access plan   │   │ app tables (yours/Prisma's)│
│ optimistic tx, undo       │   or WebSocket live    │ write: check rules, route rows to    │──▶│ routing columns / side tbl │
│ IndexedDB, multi-tab      │ ◀───────────────────── │   groups, append to outbox           │   │ clientdb_outbox → _log     │
└───────────────────────────┘   deltas per viewer    │ sequencer: outbox → ordered log      │   │ clientdb_viewer_groups …   │
                                                     │ fanout: project log onto each viewer │   └────────────────────────────┘
                                                     └──────────────────────────────────────┘
```

A write travels like this:

1. A client applies a transaction optimistically and sends it.
2. The server checks the write rules, writes the rows, computes their routing groups and any viewer membership changes, and appends the resulting actions to the outbox, all in one Postgres transaction.
3. The sequencer moves committed outbox entries into the ordered sync log.
4. Each connected or pulling client receives the log entries projected for its viewer. Its own transaction comes back as confirmed, or as rejected with a reason.

Correctness is checked by property tests. A reference interpreter of the rules acts as an oracle, and every simulated client must hold exactly what the rules allow, with no leaked payloads.

**Client layers:**

- **`@clientdb/core`'s `Replica`:** pure and deterministic. It takes local transactions and server packets, and returns change sets. It does no IO and has no reactivity.
- **`ClientView`** (in `@clientdb/client`): entities, live queries and reactive atoms, updated from the change sets.
- **Drivers:** the sync client (HTTP and WebSocket transports, lifecycle, triggers), storage (IndexedDB) and multi-tab coordination.

The Swift client follows the same split, with SwiftPM codegen from `clientdb.schema.json`, `@Observable` models and SQLite storage. `spec/replica.md` defines the semantics both clients share.

---

## Core concepts

### Sync log and sync ids
Every change becomes part of one append-only, gap-free log (`clientdb_log`). Entries are numbered by a monotonically increasing **sync id**, one entry per write transaction, with its actions as JSON. Sync ids follow commit order, so "everything after sync id N" is always well defined. A client stores the last sync id it applied (`db.lastSyncId`), and resuming means asking for everything after it.

### Outbox and sequencer
Writers don't number the log themselves: concurrent transactions can commit in a different order than they start. Each write transaction appends its actions to `clientdb_outbox`, tagged with its transaction id. The **sequencer** drains only committed entries, assigns sync ids in commit order, and writes them to the log.

The sequencer runs in one of two ways:
- **In the background:** `engine.start()`, woken in-process after each write and polling every 250 ms. Other engine instances tail the log.
- **Inline inside requests** (the default for HTTP handlers): each push sequences right after it commits, and each pull sequences before it reads.

Inline passes from any number of serverless instances are serialized by a transaction-scoped advisory lock, so they are safe to run concurrently. No logical replication or `LISTEN/NOTIFY` is involved.

### Groups and routing
Read rules compile into **group kinds**, for example `team.member(teamId)` or `team.admin(teamId)`. A **group** is a group kind applied to one id, written as a key like `team.member|<teamId>`.

- Every synced row is tagged with the groups whose members may read it. These are its routing groups, stored with the row's revision.
- Every viewer has a set of groups they belong to (`clientdb_viewer_groups`).
- A row reaches a viewer exactly when the two intersect.

Membership comes from rows. For example, a `teamMember` row with `userId = viewer` puts the viewer in `team.member|<teamId>`. So the server knows which viewers a write affects without evaluating rules per viewer. `compileAccess(permissions).explain()` prints the compiled plan.

### Move-in and move-out
Access can change in two ways, and both produce precise deltas:
- **A membership change**, such as a promotion, removal or new member, sends the viewer a `groups` action (`add` / `remove`).
  - For added groups, the viewer receives the rows of those groups. Over WebSocket they come as a partial bootstrap; when pulling, they come in the same response.
  - For removed groups, the client evicts every row that no longer intersects its groups.
- **A row move**, such as a hidden issue or a changed team, re-tags the row. Viewers who gain it receive the full row (move-in). Viewers who lose it receive an id-only delete marked `moved` (move-out), which evicts only that row; a real delete also removes its owned children.

### Bootstrap, catch-up and partial loads
- **Bootstrap** is a streamed NDJSON response:
  - first `meta`, carrying the sync id, the viewer's groups and the schema hash;
  - then rows per model, `eager:critical` models first (`ready("critical")` resolves after them, `ready("all")` after everything);
  - then the end marker.
  Rows are sent as compact arrays in schema field order.
- **Catch-up** is used on reconnect or pull with `since`. It sends the group delta, a snapshot of newly granted groups, then the log range **compacted** to the latest action per row, so clients never see superseded intermediate states. It also confirms or rejects the client's own transactions found in that range.
- **Partial loads** fetch rows of a `partial` model by index key (`issue.comments.load()`) or a whole `lazy` / `onDemand` model (`db.x.load()`), filtered by the viewer's groups. Collections report `status`: `"complete"`, `"loading"` or `"partial"`.
- **Invalidation**: after a bulk server-side change above the resync threshold, the server sends `invalidate`, and the client re-fetches that model.

### Revisions and tombstones
Every row has a **revision** drawn from one database sequence, bumped on each write and on each routing change. The client applies a server row only if its revision is newer than the one it holds, so a row that arrives through two groups, or a re-delivered one, is never applied twice or out of order. Hard deletes leave a client-side **tombstone** (the delete's revision), so a stale upsert delivered later can't resurrect the row. Evictions caused by access changes are not tombstones: if access comes back, the row is delivered and applied again.

### Optimistic writes and rebase
The client keeps, for each row, the **server base** (the last confirmed server state) and the stack of **pending transactions** that touch it. The visible row is the base with the pending operations replayed on top. When the server sends a newer base, pending writes are rebased onto it, so a local edit stays visible on top of other people's concurrent changes. When a transaction is confirmed it leaves the stack, and its effect is now part of the base. A transaction is stored as protocol ops. One `expand` step turns each op into row effects (cascades, setNull, restrict) and undo steps. Reloads run the same `expand` again on the restored outbox, so pending deletes hide their subtrees again.

Conflicts resolve per field, in the server's commit order: the last committed write wins. Unconfirmed transactions are kept and resent after reconnects, or across reloads with IndexedDB. The server deduplicates them by `(clientId, clientTxId)` in `clientdb_tx`, so each one applies exactly once.

### Rejections
If the server refuses a transaction, the whole transaction is dropped from the pending stack, so its optimistic changes disappear. Then `handle.confirmed` rejects with a `TxError`, `onTxError` is called, and its undo entry is removed.

| Code | Meaning |
|---|---|
| `Forbidden` | a write rule, field rule or `preset` refused it |
| `Validation` | an unknown field or model, a missing required field, a mutator or `validate()` error, or a changed primary-key field |
| `Conflict` | create with an existing id, or delete restricted by references |
| `NotFound` | update or delete of a row that doesn't exist |
| `AccessLost` | the client lost read access to a row it had pending writes on; issued locally on eviction |
| `SchemaOutdated` | the client's schema hash differs from the server's |

### Snapshot cache
Bootstrap can be served from an optional `snapshotStore` (`MemorySnapshotStore`, `FsSnapshotStore`, or your own, e.g. object storage). It holds per-(tenant, model, group) chunks shared by every member of a group. A chunk stays valid exactly until any action touches its group; the sequencer records that in `clientdb_group_touch` in the same transaction as the log, so a cached snapshot is never stale.

### Schema hashes and migrations
The schema has a stable **hash**, also computed per model and per field. Bootstrap and pull send it, and a client whose hash differs gets `SchemaOutdatedError` and must reload: by design there is no support for old clients. On the server, `engine.migrate()` compares the stored schema snapshot and access plan with the current ones:
- it applies versioned migrations;
- it re-routes models whose rules or shape changed, online, in batches;
- it recomputes viewer memberships when group kinds change.
See [Migrations](#migrations).

### Tenancy and row-level security
Engine-owned tables are multi-tenant: every row, log entry and membership carries `tenant_id`, which comes from your auth function (`{ tenantId, viewerId }`). With `rowLevelSecurity: true`, every engine transaction sets `clientdb.tenant`, and Postgres policies keep queries inside that tenant. The engine must run as a non-superuser role, because superusers bypass RLS. `engine.withTenant(tenantId, fn)` gives your own queries the same guard. Prisma-managed tables use a single engine tenant (`"default"`); tenancy within the app comes from your rules.

### Archive vs hard delete
- **Archive** (models with `archivable`) is a soft state: `archivedAt` and `archivedBy` are set, rows stay synced, and default collections hide them (`includeArchived()`, `db.x.archived`). An owned child counts as archived when an ancestor is. Archiving is governed by the `archive` rule and can be undone.
- **Hard delete** removes the row, cascading to owned children, and applies `onDelete` to other referencing rows. It can be undone: undo restores the subtree with the original ids. Undo is only complete if the subtree was fully loaded, which `delete()` reports as `undoable` and `loadSubtree()` ensures.

---

## Install

The packages are not published to npm yet; they ship TypeScript sources (`exports` point at `src/*.ts`). To use them in an app today:

1. Add this repository to your monorepo, e.g. as a git submodule at `vendor/clientdb`, and add `vendor/clientdb/packages/*` to your workspace globs (`workspaces` in `package.json` for Yarn or npm, `pnpm-workspace.yaml` for pnpm).
2. Depend on the packages with `workspace:*`: `@clientdb/schema`, `@clientdb/client`, `@clientdb/server`, `@clientdb/prisma`, and optionally `@clientdb/react` or `@clientdb/mobx`.
3. Let your bundler compile them. For Next.js, use `transpilePackages: ["@clientdb/schema", "@clientdb/core", "@clientdb/client", "@clientdb/server", "@clientdb/prisma", "@clientdb/react"]` in `next.config.ts`.

Requirements: Node 22+, Postgres 14+ (CI runs 16 and 17), TypeScript 5.5+ (the repo uses 7), and Prisma 7 for the Prisma integration.

---

## Quickstart: add clientdb to an existing Next.js + Prisma app

This uses the socket-free mode: no long-running process; everything runs in Next.js route handlers. The example names come from a real app (teams, members, upload links, uploads).

### 1. Generate the datamodel and add the engine tables

Add the generator to `prisma/schema.prisma`:

```prisma
generator clientdb {
  provider = "clientdb-prisma"
  output   = "../src/generated/clientdb"
}
```

Append the engine's tables as Prisma models. Prisma then owns every table, and clientdb never runs DDL:

```bash
npx clientdb-prisma models >> prisma/schema.prisma   # or put it in prisma/schema/clientdb.prisma (multi-file schema)
npx prisma migrate dev --name clientdb
npx prisma generate                                    # writes src/generated/clientdb/index.ts
```

The generator fails with a clear message when the engine models are missing.

### 2. The schema: shared by server and browser

```ts
// src/sync/schema.ts
import { fromPrisma } from "@clientdb/prisma";
import { datamodel } from "../generated/clientdb";

export const schema = fromPrisma(datamodel, {
  exclude: ["Session", "Account", "Verification", "OutboundEmail"], // never synced
  omit: { TeamInvite: ["tokenHash"], Upload: ["uploadTokenHash", "ipHash"] }, // secret columns never leave the server
  owned: ["UploadFile.upload"], // children that belong to their parent
  load: { User: "eager:critical", Team: "eager:critical", TeamMember: "eager:critical" },
});
export type Schema = typeof schema;
```

### 3. Permissions: server only

```ts
// src/sync/permissions.ts
import { definePermissions, type RowRef } from "@clientdb/server";
import { schema, type Schema } from "./schema";

export const permissions = definePermissions(schema, { viewer: "user" }, ({ viewer, and, or, named }) => {
  const memberOf = (t: RowRef<Schema, "team">) => named("team.member", t.members.some((m) => m.userId.is(viewer.id)));
  const adminOf = (t: RowRef<Schema, "team">) =>
    named("team.admin", t.members.some((m) => and(m.userId.is(viewer.id), m.role.in(["OWNER", "ADMIN"]))));
  return {
    user: { read: (u) => or(u.id.is(viewer.id), u.teamMemberships.some((m) => memberOf(m.team))) },
    team: { read: (t) => memberOf(t), update: { when: (t) => adminOf(t), fields: ["name", "brandColor"] } },
    teamMember: {
      read: (m) => memberOf(m.team),
      update: { when: (m) => adminOf(m.team), fields: ["role"] },
      delete: { when: (m) => or(adminOf(m.team), m.userId.is(viewer.id)) },
    },
    teamInvite: { read: (i) => adminOf(i.team) }, // admins only; promotion/demotion syncs automatically
    uploadLink: { read: (l) => memberOf(l.team), create: { when: (l) => memberOf(l.team) }, update: { when: (l) => memberOf(l.team) } },
    upload: { read: (u) => memberOf(u.team), update: { when: (u) => memberOf(u.team), fields: ["deletedAt"] } },
    uploadFile: { read: (f) => f.upload.canRead() },
    notification: { read: (n) => n.userId.is(viewer.id), delete: { when: (n) => n.userId.is(viewer.id) } },
  };
});
```

### 4. The engine and the route handler

```ts
// src/sync/engine.ts (server only)
import pg from "pg";
import { createEngine } from "@clientdb/server";
import { prismaTables } from "@clientdb/prisma";
import { datamodel } from "../generated/clientdb";
import { permissions } from "./permissions";
import { schema } from "./schema";

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 5 });
export const engine = createEngine({ schema, permissions, pool, tables: prismaTables(datamodel, schema) });
```

```ts
// src/app/api/sync/[...path]/route.ts
import { clientdbHandler } from "@clientdb/server/next";
import { engine } from "@/sync/engine";
import { auth } from "@/lib/auth"; // e.g. Better Auth

export const { GET, POST } = clientdbHandler(engine, {
  auth: async (request) => {
    const session = await auth.api.getSession({ headers: request.headers });
    // Prisma-managed tables use the single engine tenant "default".
    return session ? { tenantId: "default", viewerId: session.user.id } : null;
  },
});
```

The handler serves `GET …/bootstrap`, `POST …/pull`, `POST …/push` and `GET …/partial`. Same-origin requests carry the session cookie.

No route segment config is needed: route handlers run on Node.js by default (Postgres needs TCP), and a handler that reads the request is always dynamic. Don't add `export const dynamic` or `runtime`: Next 16 rejects both when `cacheComponents` is on, which `create-next-app` enables by default. Only if a parent layout sets `runtime = "edge"` (which `cacheComponents` doesn't allow either) does this file need `export const runtime = "nodejs"`.

### 5. Adopt existing rows (once per deploy)

```ts
// scripts/clientdb-migrate.ts (run after `prisma migrate deploy`, e.g. in your release step)
import { engine } from "../src/sync/engine";
await engine.migrate(); // adopts rows written outside clientdb; re-routes models whose shape or rules changed
process.exit(0);
```

Run this against a direct (non-pooled) connection: it takes a session-level advisory lock. Every run adopts rows that clientdb hasn't seen yet (inserted by seed scripts, admin tools or anything else that skipped `engine.track`), so run it again after seeding. In development, `clientdbHandler` warns on its first request when such rows exist: `clientdb: 3 uploadLink rows are not tracked (written outside clientdb, …)`.

### 6. The client

```ts
// src/sync/client.ts
"use client";
import { createSyncClient, indexedDbStorage } from "@clientdb/client";
import { schema } from "./schema";

export function startSync(userId: string) {
  return createSyncClient({
    schema,
    url: "/api/sync", // the default; relative URLs resolve against the page
    viewerId: userId,
    realtime: false, // socket-free: syncs on load, on focus/online, and after writes
    storage: indexedDbStorage({ name: `clientdb:${userId}`, schema }),
    multiTab: { name: `clientdb:${userId}` },
  });
}
```

```tsx
// once, e.g. in a provider component
const sync = startSync(session.user.id);
await sync.ready("critical"); // critical models usable (from IndexedDB or the network)

// any component
import { live, useLive } from "@clientdb/react";
import type { EntityOf } from "@clientdb/client";
import type { Schema } from "@/sync/schema";
type Upload = EntityOf<Schema, "upload">;

// live() tracks every field and relation read while rendering: status and file count stay current.
const UploadRow = live(({ upload }: { upload: Upload }) => (
  <li>{upload.status} · {upload.files.count} files</li>
));

function Uploads({ teamId }: { teamId: string }) {
  const uploads = useLive(() => sync.db.upload.where({ teamId }).orderBy("createdAt", "desc").limit(50).all, [teamId]);
  return uploads.map((u) => <UploadRow key={u.id} upload={u} />);
}
```

`useLive` tracks only what its function reads: here, which uploads are in the list. Reading `u.files.count` or `u.status` in `Uploads` itself would not be tracked, and the row would keep showing its first value (e.g. "0 files" when files arrive after their upload). Read per-row data inside a `live()` component, or inside `useLive`. In development, such untracked reads during render log a warning: `clientdb: upload.files read during render outside useLive()/live(); this component won't update when it changes`.

```tsx
// writes: optimistic, then confirmed by the server
await sync.db.uploadLink.get(linkId)!.update({ title: "Inbox" }).confirmed;
```

### 7. Keep server-side Prisma writes in sync

Wherever the app writes with Prisma (tRPC routers, server actions, webhooks), pass the changed rows to `engine.track` inside the same transaction:

```ts
import { prismaExecutor } from "@clientdb/prisma";

await prisma.$transaction(async (tx) => {
  const upload = await tx.upload.create({ data: { teamId, linkId, uploadTokenHash, files: { create: files } }, include: { files: true } });
  await engine.track(prismaExecutor(tx), [
    { model: "upload", id: upload.id },
    ...upload.files.map((f) => ({ model: "uploadFile", id: f.id })),
  ]);
});
```

Clients see the new upload on their next sync, or immediately with realtime.

---

## Schema and relations

Without Prisma, define the schema in TypeScript. With Prisma, `fromPrisma` builds the same structure for you.

```ts
import { model, schema, t } from "@clientdb/schema";

const user = model("user", { id: t.id(), name: t.string() }, { load: "eager:critical" });
const team = model("team", { id: t.id(), name: t.string() });
const teamMember = model("teamMember", { id: t.id(), userId: t.uuid(), teamId: t.uuid(), role: t.enum(["member", "admin"]).default("member") });
const issue = model(
  "issue",
  { id: t.id(), teamId: t.uuid(), title: t.string(), hidden: t.boolean().default(false), assigneeId: t.uuid().nullable(), updatedAt: t.timestamp().default(() => Date.now()) },
  { archivable: { retain: "forever" }, indexes: [["teamId", "updatedAt"]] },
);
const comment = model("comment", { id: t.id(), issueId: t.uuid(), body: t.string() }, { load: { partial: ["issueId"] } });

export const issuesSchema = schema({ user, team, teamMember, issue, comment }, (r) => [
  r.belongsTo(teamMember, "userId", user, { as: "user", inverse: "memberships" }),
  r.belongsTo(teamMember, "teamId", team, { as: "team", inverse: "members" }),
  r.belongsTo(issue, "teamId", team, { as: "team", inverse: "issues" }),
  r.belongsTo(issue, "assigneeId", user, { as: "assignee", inverse: "assignedIssues" }), // nullable FK → onDelete setNull by default
  r.belongsTo(comment, "issueId", issue, { as: "issue", inverse: "comments", owned: true }),
]);
```

- **Fields:** `t.id()` (generated client-side as UUIDv7 when omitted), `t.string()`, `t.uuid()`, `t.number()`, `t.boolean()`, `t.timestamp()` (epoch milliseconds), `t.enum([...])`, `t.json<T>()`. Modifiers: `.nullable()`, `.default(value | () => value)`, `.indexed()`. Every foreign key is indexed automatically.
- **Relations** are declared once as edges between model objects. `as` is the to-one property on the child (`issue.team`); `inverse` is the collection on the parent (`team.issues`). Names that collide with a field or another relation are compile-time errors.
- **Delete behaviour:** `onDelete: "restrict" | "setNull" | "cascade"`. The default is `setNull` for nullable foreign keys and `restrict` otherwise.
- **Owned relations** (`owned: true`, requires a non-null foreign key) mean the child lives and dies with its parent: deletes cascade, undo restores the subtree, archive state is inherited, and the child inherits the parent's read access unless `owned: { inheritAccess: false }`. Owned children whose read rule is exactly `parent.canRead()` are re-tagged in bulk when the parent's access changes.
- **Load strategies** (`load`):
  - `eager:critical`: in the first bootstrap phase.
  - `eager` (default): streamed after the critical models.
  - `lazy` / `onDemand`: fetched by the collection's `.load()`.
  - `{ partial: ["issueId"] }`: fetched per key.
  - `local`: not synced.
- **Other options:** `archivable: { retain }` adds `archivedAt`/`archivedBy` and enables archiving; `sync: false` makes a model server-only; `idFrom` and `updatedAt` are used by Prisma mappings.

### Custom classes

Entity classes are generated at runtime from the schema, with field accessors and relations on a shared prototype and rows stored compactly as arrays. Extend them with ordinary classes:

```ts
import { Model, createClient } from "@clientdb/client";

class Issue extends Model(issuesSchema, "issue") {
  get isMine() { return this.assigneeId === currentUserId; }
  rename(title: string) { return this.update({ title }); }
}

const db = createClient({ schema: issuesSchema, models: { issue: Issue } });

// Optional: make relations return your classes everywhere (team.issues → Issue[])
declare module "@clientdb/client" {
  interface Register { schema: typeof issuesSchema; models: { issue: Issue } }
}
```

Instances are created by the client (`db.issue.create(...)`), never with `new`. Getters on custom classes are reactive like everything else.

---

## Prisma

schema.prisma stays the source of truth: models, fields, nullability, defaults, ids and relations come from it, and the tables stay Prisma's.

**Why a generator.** The datamodel inside Prisma Client lacks nullability, ids, defaults, referential actions and native types, and `@prisma/internals` is a heavy, unstable dependency. The `clientdb-prisma` generator runs with `prisma generate` and writes Prisma's official DMMF as plain `as const` data. That data is safe to import in the browser and has literal types, so `fromPrisma` infers a fully typed schema. Nothing else is generated: entity classes are still built at runtime.

**`fromPrisma(datamodel, options)`**

| Prisma | clientdb |
|---|---|
| model `UploadLink` | model key `uploadLink` (camelCase, like Prisma Client) |
| `String` / `String @db.Uuid` | `string` / `uuid` |
| `Int`, `Float`, `BigInt` | `number` (BigInt converted; exact up to 2^53) |
| `DateTime` | `timestamp` (epoch ms); `timestamp` without time zone is read as UTC |
| `Boolean`, `Json`, `Decimal` | `boolean`, `json`, `string` |
| enums | `enum` values |
| `String[]` and other lists | arrays (`json` field) |
| `?` optional | `.nullable()` |
| `@default(uuid(7) / uuid() / cuid() / now() / literal)` | client-side default (ids become UUIDv7) |
| `@updatedAt` | default now, set on every write |
| `@id` named `id` (String) | `id` |
| `@@id([a, b])`, or `@id` on another field | derived `id` = key fields joined with `\|` (e.g. `` `${linkId}\|${memberId}` ``); key fields can't be updated |
| relation with `fields: [fk]` | `belongsTo` edge; the back-relation becomes the inverse |
| `onDelete: Cascade / SetNull / other` | `cascade` / `setNull` / `restrict` (defaults as in Prisma) |

Options, all typed against your datamodel (typos are compile errors):

- `exclude: ["Session", …]`: models that never sync. Relations into them are dropped; the foreign key stays a plain field.
- `omit: { Model: ["field"] }`: columns that never leave the server. They keep their database defaults when clients insert.
- `owned: ["Child.relation"]`: owned relations.
- `load: { Model: strategy }`.

The engine's own Prisma models (`clientdb_*` tables) are always skipped.

**Storage on Prisma's tables.** `prismaTables(datamodel, schema)` maps each model to its table, columns and native types. Client writes go straight into Prisma's tables, with typed parameter casts, `@updatedAt` and composite keys handled. Each synced row has a metadata row in `clientdb_row` (revision, routing groups, last synced value); the app's tables are never altered. Tests check that `prisma migrate diff --exit-code` reports no drift after the engine has run.

**`engine.track(executor, changes)`.** Writes the app makes itself are invisible to the engine until tracked:

- Call it inside the same transaction, with `prismaExecutor(tx)` for a Prisma interactive transaction or a `pg` client. The sync log then commits or rolls back with the app's write.
- `changes` lists `{ model, id }` for every row created, updated or deleted. Use the clientdb model key; for composite keys, the derived id.
- The "before" state comes from the last synced value in `clientdb_row`, so move-ins, move-outs and membership changes are computed exactly as for client writes.
- When you track a deleted parent, rows Postgres removed by `ON DELETE CASCADE` or nulled by `SET NULL` are found and synced too.
- Writes that are never tracked stay stale for clients until a later tracked write touches the row or `engine.resync(model)` runs (e.g. after a bulk SQL backfill). `engine.resync()` without a model resyncs every synced model.
- Rows inserted without tracking are invisible to clients until adopted: `engine.migrate()` adopts them on every run, and `engine.untracked()` lists them per model. `clientdbHandler` warns about them on its first request in development (`warnUntracked`, default on unless `NODE_ENV` is `production`).

**`engine.migrate()` with Prisma**:

- The first run adopts every existing row, about 2 s for 20k rows. Later runs adopt rows written outside clientdb since (seeds, admin tools); `MigrateResult.adopted` counts them per model.
- Later runs re-route models whose fields (from a `prisma migrate`) or permission rules changed.
- It runs no DDL on your tables. Clients built with the old schema get `SchemaOutdatedError`.

The test fixture is ShareKit's real schema, permissions and integration tests in `packages/prisma/test/sharekit`.

---

## Server engine and permissions

```ts
const permissions = definePermissions(schema, { viewer: "user", groups: { /* explicit groups */ } }, (h) => ({
  model: {
    read: (row) => …,                                   // which viewers receive the row
    create: { when: (row) => …, preset: { authorId: h.viewer.id } },
    update: { when: (row) => …, fields: ["title"] | { title: true, hidden: (row) => … } },
    delete: { when: (row) => … },
    archive: { when: (row) => … },                      // archive and unarchive
    validate: async ({ op, before, after, viewerId, db }) => null | "error message",
  },
}));
```

- Models without a `read` rule never sync, and a missing write rule means that operation is refused.
- `update.when` must hold for the row before **and** after the change, so nobody can move a row out of their own reach or into someone else's.
- `fields` restricts which fields may change; a function value adds a rule for that field.
- `preset` forces values on create, e.g. the author.
- `validate` runs arbitrary async checks (aggregates, uniqueness) in the write transaction.

**Rule language** (fully typed through your relations):

- `row.field.is(value | viewer.id)`, `.isNot`, `.in([...])`, `.notIn`, `.isNull()`, `.notNull()`; boolean fields can be used directly (`and(i.hidden, …)`).
- `row.relation.field…` follows to-one relations; `row.collection.some((child) => …)` expresses membership through child rows.
- `and`, `or`, `not`, `public` (visible to everyone, including anonymous read-only sessions), `authenticated` (every signed-in viewer).
- `row.relation.canRead()` reuses another model's read rule, and `canRead({ except: ["name"] })` reuses it without some named branches.
- `named("team.admin", expr)` gives a branch a stable group name.
- `viewer.row.field` compares the viewer's own fields with literals, e.g. `viewer.row.role.in(["staff"])`.

**How rules become groups** (see [Groups and routing](#groups-and-routing)):

- `team.members.some(m => m.userId.is(viewer.id))` compiles to a group per team. A membership filter such as `m.role.in([...])` compiles to a separate group kind, so promotion and demotion are group deltas.
- `row.id.is(viewer.id)` and `row.userId.is(viewer.id)` compile to per-user groups.
- Viewer-row filters compile to groups computed from the viewer's own row.
- `public` compiles to one global group, and so does `authenticated` (for signed-in viewers only).

Write rules are checked by the rule interpreter in the write transaction. They are not routed, so they can use anything the language expresses.

**Deny groups.** `and(not(d.blocks.some((b) => b.userId.is(viewer.id))), memberOf(d.team))` compiles to a per-user deny tag: the row is withheld from blocked users even when another branch allows it. Blocking and unblocking cause move-out and move-in.

**Explicit groups** are the escape hatch for logic outside the routable language:

```ts
groups: {
  auditors: {
    members: async (viewerId, db) => ((await db.get("user", viewerId))?.auditor ? ["*"] : []),
    affects: { user: (row) => row.id as string }, // which writes change whose membership ("*" = all viewers)
  },
},
// in a rule:   and(doc.audited, group("auditors"))   or anchored:   group("projectGuests", p.id)
```

**What the compiler rejects, and why.** Every read rule must be routable: the engine has to decide which viewers see a row from the row's own data and the viewer's memberships, without evaluating rules per viewer. Rules are rejected with `AccessCompileError` at engine creation when:

- **A branch combines two viewer access paths**, e.g. member of the team *and* of the project in one `and`. That would need an intersection of groups. Split it into separate branches or use an explicit group.
- **A viewer comparison is anything other than equality with `viewer.id`** (no `isNot(viewer.id)`, no ordering). Viewer-row filters must compare the viewer's own fields with literals.
- **A membership row is filtered by something other than its own fields**, or by viewer-dependent values.
- **A negation is anything other than a whole-rule deny of a single-condition membership**, i.e. `and(not(…), or(…))`. `not(public)` and negated explicit groups are rejected too.
- **A read branch has no viewer condition**, e.g. `read: (i) => not(i.hidden)` or `read: (u) => u.deletedAt.isNull()`. That would let every signed-in user read the row (on Prisma tables, every user of the app). Write `and(authenticated, not(i.hidden))` if that is intended, or `public` to include anonymous sessions.
- **One `named` group name is used for two different access paths.** For example, `or(role.is("OWNER"), role.is("ADMIN"))` under one name; write `role.in(["OWNER", "ADMIN"])` instead.
- **`canRead()` references are cyclic**, or a relation is unknown.

**Server-side mutators** (optional, non-optimistic): `createEngine({ mutators: { archiveProject: { validate, run: async (api, args) => { await api.apply(op); } } } })`, called from clients with `db.call("archiveProject", args)`. They run in one transaction with permission checks; `api.asSystem()` applies ops without them. Results arrive through sync.

**Engine options:**

- `schema`, `permissions`, `pool` (a `pg.Pool`).
- `tables`: default engine-owned `m_<model>` tables, or `prismaTables(...)`.
- `snapshotStore`, `rowLevelSecurity`, `migrations`, `mutators`.
- `resyncInvalidateThreshold`: above it, bulk changes send `invalidate`.
- `bulkInherit`: set-based re-tagging, default true.

Server-side helpers:

- `engine.systemWrite(tenantId, ops)` writes without permission checks (seeding, jobs).
- `engine.resync(model)` announces bulk SQL changes; `engine.resync()` does it for every synced model.
- `engine.untracked()` lists rows written outside clientdb that clients never receive (Prisma tables); `engine.migrate()` adopts them.
- `engine.idle()` waits until the outbox is drained (useful in tests).

---

## Client API

```ts
const db = sync.db; // or createClient({ schema, transport, … }) for custom transports and tests

// Reads (synchronous and reactive)
db.issue.get(id);                                    // entity | undefined
db.issue.all; db.issue.count; db.issue.first; db.issue.isEmpty;
db.issue.where({ teamId, hidden: false, priority: { gte: 2 } })  // equality, arrays ("in"), ranges (gt/gte/lt/lte)
  .orderBy("priority", "desc").orderBy("updatedAt")  // later orderBy calls are tie-breakers
  .limit(20).all;                                     // live, maintained incrementally while observed
db.issue.where((i) => i.title.includes("bug"));       // predicates: re-run on change (not incremental)
issue.team.name; team.issues.count; issue.assignee?.name;   // typed relations (indexed)
issue.comments.status; await issue.comments.load();  // partial/lazy models
db.issue.archived; db.issue.includeArchived();

// Writes (optimistic; each returns a TxHandle: id, status, sent, confirmed, rejection)
const issue = db.issue.create({ teamId, title: "New" });
await issue.update({ title: "Renamed" }).confirmed;
issue.title = "Draft"; issue.isDirty; issue.dirtyFields; issue.save(); issue.revert();  // assign, then save or revert
db.tx(() => { a.update({ … }); db.comment.create({ … }); });          // one atomic server transaction
issue.archive(); issue.unarchive(); issue.isArchived;
await issue.loadSubtree(); const { undoable } = issue.delete();       // hard delete, cascades owned children

// Undo / redo (local history of this client's transactions)
db.undo(); db.redo(); db.canUndo; db.canRedo;
db.undoGroup(() => { … });                           // several transactions as one undo step
```

- **Undo** sends inverse transactions; undoing a hard delete restores the subtree with the original ids. A field someone else changed in the meantime is left alone and reported in `UndoResult.skipped`. Rejected transactions leave the undo stack.
- **Saving** is explicit by default; `autoSave: "microtask"` saves field assignments automatically. Writes are batched per microtask; `db.flush()` sends them now.
- **Other client state:** `db.pendingCount`, `db.lastSyncId`, `db.groups`, `db.clientId`.
- **Queries** are interned by spec while observed and released when nothing observes them. Without `orderBy`, the order is unspecified.
- **Anonymous sessions:** `viewerId: null` gives a read-only client that sees only `public` rows.

**Reactivity:**

- **Default, built-in signals:** fine-grained and lazily allocated per field, collection and relation. From `@clientdb/react`:
  - `useLive(() => …, deps)` re-renders only when the result changes. It tracks what the function reads, not what the component reads afterwards from the returned entities.
  - `live(Component)` tracks every read during the component's render (like MobX `observer`) and memoizes it on its props. Use it for components that render entity fields and relations, e.g. list rows.
  - In development, a field or relation read during render outside both logs a one-time warning, because that component won't update.
- **MobX:** `createClient({ reactivity: mobxReactivity(mobx) })` (or the same option on `createSyncClient`) makes every entity field, relation, collection, status and dirty flag observable. Wrap components in `observer()` and read data directly. Don't use `useLive` inside `observer` components; it throws. Types are identical with either reactivity.

---

## Sync modes

| | Realtime (`realtime: true`, default) | Socket-free (`realtime: false`) |
|---|---|---|
| Server | `createSyncServer(engine, { authenticate })` on Node (HTTP + WebSocket `/live`), usually with `engine.start()` | `clientdbHandler` in Next.js, or `createFetchHandler(engine, { authenticate })` on any fetch-standard runtime; no `engine.start()` |
| Delivery | pushed instantly; catch-up on reconnect | on load, focus/visibility/online, after writes, every `syncIntervalMs`, or `await sync.sync()` |
| Writes | over the socket, resent after reconnect | `POST …/pull` carries pending writes and pulls in one round trip |

Both modes share the same log, so mixed deployments work (e.g. a WebSocket server plus serverless writers). `sync.sync()` also works in realtime mode. Concurrent `sync()` calls coalesce.

**Endpoints:**

- `GET /bootstrap[?models=a,b]` (NDJSON)
- `POST /pull`, with `{ protocol: 2, clientId, since, knownGroups, txs? }`, answered with NDJSON messages: `meta`, `actions`, `end` (with confirmations and rejections), or `reset` if the client is ahead of the server
- `POST /push`
- `GET /partial?model=&field=&key=`
- `WS /live` (realtime only)

Rows travel as arrays in schema field order; the full message catalogue is `spec/protocol.md` and `spec/protocol.schema.json`. A client speaking another protocol version gets `ProtocolMismatch`; one built against another schema gets `SchemaOutdatedError`. Either way it should reload.

`createSyncClient` options:

- `url`, `auth` (a token, sent as `Authorization: Bearer …` over HTTP and as `?token=` on the WebSocket; same-origin cookies also work; servers read it with `requestToken(request)`);
- `storage`, `multiTab`;
- `realtime`, `syncOnLoad` (default true), `syncOnFocus` (default `!realtime`), `syncIntervalMs`, `pushOnWrite` (default true);
- `reconnect: { minDelayMs, maxDelayMs }`, `onError` (network or storage errors; the client keeps retrying and `status` shows `offline` or `outdated`);
- plus every client option (`viewerId`, `models`, `reactivity`, `autoSave`, `undoLimit`, `onTxError`).

`sync.ready("critical" | "all")`, `sync.status`, `sync.role` (`"leader" | "follower"`), `sync.reconnectNow()`, `sync.close()`.

**Inline sequencing:** `inlineSequencing` defaults to true in all handlers; that's what makes serverless work without a background process. With a dedicated `engine.start()` process, you may set it to false.

---

## IndexedDB and multi-tab

- **`storage: indexedDbStorage({ name, schema })`.** Use one database per user (and tenant).
  - **What's stored:** server-confirmed rows with revisions and groups, the sync position, and an outbox journal with one durable record per transaction.
  - **On reload:** the client starts offline-first, `ready()` resolves from disk, and the client resumes from its sync id. Unsent writes are re-applied and resent; the server deduplicates them.
  - **Schema changes:** if a model's shape changed, only that model's rows are dropped and refetched (`GET …/bootstrap?models=…`).
  - **Layout:** fixed (it doesn't depend on the schema). Swift uses the same logical layout in SQLite.
- **`multiTab: { name }`** (needs `storage`). Every tab writes its transactions to the shared outbox journal, so they are durable as soon as they are made. One tab is elected leader with Web Locks; it owns the connection and the stored rows. It sends what the journal holds and broadcasts server packets to the other tabs over `BroadcastChannel`. Followers' `sync()` calls go through the leader, and leadership moves when the leader closes.

---

## Postgres and Neon

- No logical replication, no `LISTEN/NOTIFY` requirement, no extensions: the engine uses an outbox table, sequences and advisory locks. It works on Neon, including scale-to-zero and branch restores, and on any managed Postgres.
- **Serverless (Vercel and similar):**
  - Use the Node.js runtime (the default for route handlers; `pg` needs TCP) and a small pool (`max` 3–5).
  - Request-time locks are transaction-scoped, so a transaction-mode pooler (Neon's pooled URL, PgBouncer) works.
  - Run `engine.migrate()` (session advisory lock) and long-running `engine.start()` / WebSocket servers over a direct connection.
- **Cost per write transaction:** the app's rows plus one outbox row, moved to the log by the sequencer. On Prisma tables, there is also one `clientdb_row` upsert per synced row.

## Migrations

**Engine-owned tables:**

- `createEngine({ migrations: [migration(1, { name, sql, run, resync: ["issue"] })] })`, then `await engine.migrate()` at deploy.
- Migrations run once, under a lock, each in its own transaction. Changing the schema without a migration is refused.
- `resync` announces bulk SQL changes: clients get per-row actions, or a model invalidation above `resyncInvalidateThreshold`.
- Changed permission rules re-route the affected models online, and viewer memberships are recomputed when group kinds change.
- Clients with the old schema hash must reload.

**Prisma tables:** use `prisma migrate` for all DDL, then `engine.migrate()`, which adopts rows, re-routes changed models and applies any data-only clientdb migrations.

---

## Limits

- **Not on npm yet.** Consume from source (see [Install](#install)). The license is not decided yet.
- **One engine tenant on Prisma tables** (`"default"`). Tenancy inside the app comes from your rules. Row-level security applies to engine-owned tables only.
- **Rejected by `fromPrisma` with clear errors:**
  - non-String ids;
  - composite foreign keys;
  - `@map` on enum values;
  - `Bytes` and unsupported types (omit them);
  - database-computed defaults (`autoincrement()`, `dbgenerated()`) on fields clients create. Omit the field, or exclude the model.
- **`fromPrisma` has no `archivable` option.** With Prisma, model soft deletes as normal fields (e.g. `deletedAt`).
- **Untracked app writes don't sync** until tracked, resynced, or adopted by the next `engine.migrate()` (inserts only; `clientdbHandler` warns about them in development).
- **BigInt** values beyond 2^53 lose precision on clients.
- **Field-level read permissions don't exist.** Read rules are per row; put sensitive fields in their own model, or `omit` them with Prisma. Write rules can be per field.
- **Mutators are server-side only,** with no optimistic client preview.
- **Not built yet:**
  - the purge job for `archivable.retain`, so archived rows are kept;
  - truncation of the sync log, so it grows until you prune old entries yourself (clients behind the pruned range need a fresh bootstrap);
  - scale-out infrastructure (cells, tenant directory, posting-list delta index);
  - a TC39 Signals adapter.
- **Collaborative text editing** is out of scope; the design leaves room for it.

Single-node performance is in `bench/RESULTS.md`, e.g. mutation p50 1.3 ms, commit to another client p50 2 ms, ~3,000 tx/s with 16 writers, a 25k-row bootstrap in 114–199 ms, and Prisma-table overhead.

---

## Development

| Package | Purpose |
|---|---|
| `@clientdb/schema` | Models, relation edges, schema metadata, hashes, snapshots and diffs, schema IR (`exportSchema`, `schemaFromIR`) |
| `@clientdb/core` | Protocol v2 types, the pure `Replica` state machine, `completeRow`, the conformance runner |
| `@clientdb/client` | `ClientView` (entities, live queries, transactions, undo), sync client, IndexedDB, multi-tab |
| `@clientdb/mobx` / `@clientdb/react` | Reactivity adapters |
| `@clientdb/server` | Permissions, compiler, engine, sequencer, Node/fetch/Next.js endpoints, migrations |
| `@clientdb/prisma` | Generator, `fromPrisma`, Prisma table mapping, `prismaExecutor` |
| `@clientdb/fixtures` | Test schemas: the agency validation domain and the issues example |

```bash
corepack enable    # once; uses the Yarn version pinned in package.json
yarn install
yarn spec:generate # regenerate spec/schemas and spec/vectors from the reference core (CI checks they are current)
yarn workspace @clientdb/prisma generate # Prisma fixture client + datamodel (needed by typecheck, prisma tests, bench:prisma)
yarn typecheck
yarn test          # server and Prisma tests need Postgres: CLIENTDB_TEST_PG=postgres://… (skipped when unset)
yarn bench         # client benchmarks; compare with bench/baseline/legacy-core.results.ndjson
yarn bench:server  # server benchmarks (Postgres)
yarn bench:prisma  # ShareKit schema: engine-owned tables vs Prisma-managed tables
yarn web dev       # the website and docs (Next.js, web/), on http://localhost:3000
yarn web build
```

The website and documentation live in `web/`: a Next.js App Router app whose docs are MDX files in `web/content/docs/`. Its components and theme are ported from sharekit's design system (`web/ui/`).
