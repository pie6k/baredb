# clientdb v2

**clientdb: your Postgres, right in the client. Instant, and safe by one permissions file.** Docs: [clientdb.com](https://clientdb.com).

A type-safe sync engine for Postgres apps. Clients hold a fast, reactive, offline-capable copy of exactly the rows they may read. The server derives what each client receives from one typed permissions definition. There are no per-endpoint queries and no hand-written invalidation.

- **Client** (`@clientdb/client`): an in-memory store with typed entities, relations, live collections, optimistic transactions, undo/redo, archive and hard delete, IndexedDB persistence and multi-tab support. It is reactive with built-in signals, or MobX through `@clientdb/mobx`, and React through `@clientdb/react`.
- **Server** (`@clientdb/server`): a permission compiler, routing, a transactional outbox with a sequencer, and the sync endpoints. Clients connect over socket-free HTTP (the default) or a live WebSocket; a Next.js App Router plug-in is included.
- **Spec and core** (`spec/`, `@clientdb/core`): a language-neutral spec, and the client replica as a pure state machine (`Replica`). It covers local transactions, rebase, cascades, undo, and how server input is applied. The JS client and the Swift client (`swift/`) both implement it and pass the same conformance vectors; the server's write rules are checked against the same vectors.
- **Prisma** (`@clientdb/prisma`): derives the schema from schema.prisma, runs on Prisma-managed tables, and syncs writes made outside clientdb (Prisma Client, raw SQL, other services) through generated Postgres triggers.

Contents: [Architecture](#architecture) · [Core concepts](#core-concepts) · [Install](#install) · [Quickstart: Next.js + Prisma](#quickstart-add-clientdb-to-an-existing-nextjs--prisma-app) · [Schema](#schema-and-relations) · [Prisma](#prisma) · [Permissions](#server-engine-and-permissions) · [Client API](#client-api) · [Sync modes](#sync-modes) · [Persistence](#indexeddb-and-multi-tab) · [Postgres and Neon](#postgres-and-neon) · [Migrations](#migrations) · [Limits](#limits) · [Development](#development)

---

## Architecture

```
 browser tab(s)                                   server (Node / Next.js route handlers)                 Postgres
┌───────────────────────────┐   pull / push (HTTP)   ┌──────────────────────────────────────┐   ┌────────────────────────────┐
│ db.todo.where(…)   (live) │ ─────────────────────▶ │ permissions → compiled access plan   │   │ app tables (yours/Prisma's)│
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
Every change becomes part of one append-only, gap-free log (`clientdb_log`). Entries are numbered by a monotonically increasing **sync id**, one entry per write transaction, with its actions as JSON. Sync ids follow commit order, so "everything after sync id N" is always well defined. A client stores the last sync id it applied (`db.$lastSyncId`), and resuming means asking for everything after it.

### Outbox and sequencer
Writers don't number the log themselves: concurrent transactions can commit in a different order than they start. Each write transaction appends its actions to `clientdb_outbox`, tagged with its transaction id. The **sequencer** drains only committed entries, assigns sync ids in commit order, and writes them to the log.

The sequencer runs in one of two ways:
- **In the background:** `engine.start()`, woken in-process after each write and polling every 250 ms. Other engine instances tail the log.
- **Inline inside requests** (the default for HTTP handlers): each push sequences right after it commits, and each pull sequences before it reads.

Inline passes from any number of serverless instances are serialized by a transaction-scoped advisory lock, so they are safe to run concurrently. No logical replication or `LISTEN/NOTIFY` is involved.

### Groups and routing
Read rules compile into **group kinds**, for example "members of a project" or "admins of a project" (`project.admin(projectId)`). A **group** is a group kind applied to one id, written as a key like `project.admin|<projectId>`.

- Every synced row is tagged with the groups whose members may read it. These are its routing groups, stored with the row's revision.
- Every viewer has a set of groups they belong to (`clientdb_viewer_groups`).
- A row reaches a viewer exactly when the two intersect.

Membership comes from rows. For example, a `member` row with `userId = viewer` and role `admin` puts the viewer in `project.admin|<projectId>`. So the server knows which viewers a write affects without evaluating rules per viewer. `compileAccess(permissions).explain()` prints the compiled plan.

### Move-in and move-out
Access can change in two ways, and both produce precise deltas:
- **A membership change**, such as a promotion, removal or new member, sends the viewer a `groups` action (`add` / `remove`).
  - For added groups, the viewer receives the rows of those groups. Over WebSocket they come as a partial bootstrap; when pulling, they come in the same response.
  - For removed groups, the client evicts every row that no longer intersects its groups.
- **A row move**, such as a todo made private or moved to another project, re-tags the row. Viewers who gain it receive the full row (move-in). Viewers who lose it receive an id-only delete marked `moved` (move-out), which evicts only that row; a real delete also removes its owned children.

### Bootstrap, catch-up and partial loads
- **Bootstrap** is a streamed NDJSON response:
  - first `meta`, carrying the sync id, the viewer's groups and the schema hash;
  - then rows per model, `eager:critical` models first (`db.$ready("critical")` resolves after them, `db.$ready("all")` after everything);
  - then the end marker.
  Rows are sent as compact arrays in schema field order.
- **Catch-up** is used on reconnect or pull with `since`. It sends the group delta, a snapshot of newly granted groups, then the log range **compacted** to the latest action per row, so clients never see superseded intermediate states. It also confirms or rejects the client's own transactions found in that range.
- **Partial loads** fetch rows of a `partial` model by index key, or a whole `lazy` / `onDemand` model, filtered by the viewer's groups. Reading a collection (`todo.comments.all`, `.count`, …) fetches what's missing automatically; reads in the same tick are batched and each set is fetched once. Collections report `isLoading` and `status` (`"complete"`, `"loading"` or `"partial"`). `preload()` starts a fetch early, as an optimisation (e.g. on hover), and returns a promise.
- **Invalidation**: after a bulk server-side change above the resync threshold, the server sends `invalidate`, and the client re-fetches that model.

### Revisions and tombstones
Every row has a **revision** drawn from one database sequence, bumped on each write and on each routing change. The client applies a server row only if its revision is newer than the one it holds, so a row that arrives through two groups, or a re-delivered one, is never applied twice or out of order. Hard deletes leave a client-side **tombstone** (the delete's revision), so a stale upsert delivered later can't resurrect the row. Evictions caused by access changes are not tombstones: if access comes back, the row is delivered and applied again.

### Optimistic writes and rebase
The client keeps, for each row, the **server base** (the last confirmed server state) and the stack of **pending transactions** that touch it. The visible row is the base with the pending operations replayed on top. When the server sends a newer base, pending writes are rebased onto it, so a local edit stays visible on top of other people's concurrent changes. When a transaction is confirmed it leaves the stack, and its effect is now part of the base. A transaction is stored as protocol operations. One `expand` step turns each operation into row effects (cascades, setNull, restrict) and undo steps. Reloads run the same `expand` again on the restored outbox, so pending deletes hide their subtrees again.

Conflicts resolve per field, in the server's commit order: the last committed write wins. Unconfirmed transactions are kept and resent after reconnects, or across reloads with IndexedDB. The server deduplicates them by `(clientId, clientTransactionId)` in `clientdb_transactions`, so each one applies exactly once.

### Rejections
If the server refuses a transaction, the whole transaction is dropped from the pending stack, so its optimistic changes disappear. Then `handle.confirmed` rejects with a `TransactionError`, `onTransactionError` is called, and its undo entry is removed.

| Code | Meaning |
|---|---|
| `Forbidden` | a write rule or field rule refused it; the message names the branches that failed, e.g. `Forbidden: todo.update (author: no, editor: no)` |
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
Engine-owned tables are multi-tenant: every row, log entry and membership carries `tenant_id`, which comes from your `viewer` callback (`return { viewer: userId, tenant: orgId }`). With `rowLevelSecurity: true`, every engine transaction sets `clientdb.tenant`, and Postgres policies keep queries inside that tenant. The engine must run as a non-superuser role, because superusers bypass RLS. `engine.withTenant(tenant, fn)` gives your own queries the same guard. On Prisma-managed tables, `viewer` returns just the user id: the engine uses a single internal tenant, and tenancy within the app comes from your rules.

### Archive vs hard delete
- **Archive** (models with `archivable`) is a soft state: `archivedAt` and `archivedBy` are set, rows stay synced, and default collections hide them (`includeArchived()`, `db.x.archived`). An owned child counts as archived when an ancestor is. Archiving is governed by the `archive` rule and can be undone.
- **Hard delete** removes the row, cascading to owned children, and applies `onDelete` to other referencing rows. It can be undone: undo restores the subtree with the original ids. Undo is only complete if the subtree was on the device, which `delete()` reports as `undoable`; `delete({ ensureUndoable: true })` fetches the missing descendants first.

---

## Install

The packages are not published to npm yet; they ship TypeScript sources (`exports` point at `src/*.ts`). To use them in an app today:

1. Add this repository to your monorepo, e.g. as a git submodule at `vendor/clientdb`, and add `vendor/clientdb/packages/*` to your workspace globs (`workspaces` in `package.json` for Yarn or npm, `pnpm-workspace.yaml` for pnpm).
2. Depend on the packages with `workspace:*`: `@clientdb/schema`, `@clientdb/client`, `@clientdb/server`, `@clientdb/prisma`, and optionally `@clientdb/react` or `@clientdb/mobx`.
3. Let your bundler compile them. For Next.js, use `transpilePackages: ["@clientdb/schema", "@clientdb/core", "@clientdb/client", "@clientdb/server", "@clientdb/prisma", "@clientdb/react"]` in `next.config.ts`.

Requirements: Node 22+, Postgres 14+ (CI runs 16 and 17), TypeScript 5.5+ (the repo uses 7), and Prisma 7 for the Prisma integration.

---

## Quickstart: add clientdb to an existing Next.js + Prisma app

This uses the socket-free mode (the default): no long-running process; everything runs in Next.js route handlers. The examples use a small todo app with four Prisma models: `User`, `Project`, `Member` (a user's membership in a project, with role `member` or `admin`) and `Todo` (`title`, `done`, `isPrivate`, `createdAt`, `projectId`, `authorId`).

### 1. Generate the Prisma models and add the engine tables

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
import { prismaModels } from "@/generated/clientdb";

export const schema = fromPrisma(prismaModels, {
  omit: { User: ["email", "passwordHash"] }, // columns that never leave the server
  owned: ["Member.project"], // children that belong to their parent
  load: { User: "eager:critical", Project: "eager:critical", Member: "eager:critical" },
});
export type Schema = typeof schema;
```

`fromPrisma` also stores how each model maps to its Prisma table, so from here on the app only passes `schema` around. Auth models (`Session`, `Account`, `Verification`, `VerificationToken`) never sync unless listed in `include`, and a column whose name looks secret (token, secret, hash, password, salt, key) must be in `omit` or in `sync` before the schema builds.

### 3. Permissions: server only

One file per model. A shared base file creates the typed helpers (`$` and `rules`) and the conditions several models reuse:

```ts
// src/sync/permissions/base.ts
import { createRules } from "@clientdb/server";
import { schema } from "../schema";

export const { $, rules } = createRules(schema); // the viewer is a row of the `user` model

// A rule function: a typed, reusable condition on a project
export const isMember = rules.fn("project", (project) => {
  return project.members.some((member) => {
    return member.userId.is($.viewer.id);
  });
});

// Optional name: a stable, readable group id (only needed for widely shared conditions)
export const isAdmin = rules.fn(
  "project",
  (project) => {
    return project.members.some((member) => {
      return $.all(member.userId.is($.viewer.id), member.role.is("admin"));
    });
  },
  { name: "project.admin" },
);
```

```ts
// src/sync/permissions/todo.ts
import { $, rules, isAdmin, isMember } from "./base";

export const todoRules = rules("todo", {
  read: (todo) => {
    return $.anyOf({
      shared: [todo.isPrivate.is(false), isMember(todo.project)],
      author: todo.authorId.is($.viewer.id),
      admin: isAdmin(todo.project),
    });
  },
  create: {
    when: (todo) => {
      return isMember(todo.project);
    },
    enforce: { authorId: $.viewer.id }, // must equal the viewer's id, or the write is rejected
  },
  update: {
    when: (todo) => {
      return isMember(todo.project);
    },
    fields: ["title", "done"],
  },
  delete: {
    when: (todo) => {
      return $.anyOf({
        author: todo.authorId.is($.viewer.id),
        admin: isAdmin(todo.project),
      });
    },
  },
});
```

```ts
// src/sync/permissions/project.ts
import { rules, isAdmin, isMember } from "./base";

export const projectRules = rules("project", {
  read: (project) => {
    return isMember(project);
  },
  update: {
    when: (project) => {
      return isAdmin(project);
    },
    fields: ["name"],
  },
});
```

```ts
// src/sync/permissions/member.ts
import { $, rules, isAdmin, isMember } from "./base";

export const memberRules = rules("member", {
  read: (member) => {
    return isMember(member.project); // promotion and demotion sync automatically
  },
  create: {
    when: (member) => {
      return isAdmin(member.project);
    },
  },
  update: {
    when: (member) => {
      return isAdmin(member.project);
    },
    fields: ["role"],
  },
  delete: {
    when: (member) => {
      return $.anyOf({
        admin: isAdmin(member.project),
        leaving: member.userId.is($.viewer.id),
      });
    },
  },
});
```

```ts
// src/sync/permissions/user.ts
import { $, rules, isMember } from "./base";

export const userRules = rules("user", {
  read: (user) => {
    return $.anyOf({
      self: user.id.is($.viewer.id),
      teammate: user.memberships.some((membership) => {
        return isMember(membership.project);
      }),
    });
  },
});
```

```ts
// src/sync/permissions/models.ts
export * from "./member";
export * from "./project";
export * from "./todo";
export * from "./user";
```

```ts
// src/sync/permissions/index.ts
import { definePermissions } from "@clientdb/server";
import * as modelRules from "./models";

export const permissions = definePermissions(modelRules);
```

`definePermissions` takes the rule sets from the module (other exports are ignored) and the schema from them. Outside production a model with no rules is an error that names it; mark models that should never sync with `rules("auditLog", "server-only")`.

### 4. The engine and the route handler

```ts
// src/sync/engine.ts (server only)
import { createEngine } from "@clientdb/server";
import { permissions } from "./permissions";
import { schema } from "./schema";

export const engine = createEngine({ schema, permissions, database: process.env.DATABASE_URL });
```

The engine opens its own pool (5 connections on serverless hosts) on first use. In development one engine per database survives hot reloads. Without `database`, it reads `DATABASE_URL` and logs once that it did; pass a `pg.Pool` instead to manage connections yourself.

```ts
// src/app/api/sync/[...path]/route.ts
import { clientdbHandler } from "@clientdb/server/next";
import { getSession } from "@/lib/auth"; // your auth library
import { engine } from "@/sync/engine";

export const { GET, POST } = clientdbHandler(engine, {
  viewer: async (request) => {
    const session = await getSession(request);
    return session?.userId ?? null; // the id of a `user` row, or null when signed out
  },
});
```

The handler serves `GET …/bootstrap`, `POST …/pull`, `POST …/push` and `GET …/partial`. Same-origin requests carry the session cookie, and `viewer(request)` is the only place identity comes from: the server never reads it from the client. Returning `null` answers 401, or opens an anonymous read-only session when the handler has `anonymous: true`.

No route segment config is needed: route handlers run on Node.js by default (Postgres needs TCP), and a handler that reads the request is always dynamic. Don't add `export const dynamic` or `runtime`: Next 16 rejects both when `cacheComponents` is on, which `create-next-app` enables by default. Only if a parent layout sets `runtime = "edge"` (which `cacheComponents` doesn't allow either) does this file need `export const runtime = "nodejs"`.

### 5. Adopt existing rows (once per deploy)

```bash
# after `prisma migrate deploy`, e.g. in your release step
npx clientdb migrate src/sync/engine.ts
```

`clientdb migrate` imports the module, runs `engine.migrate()` and prints what it did (`clientdb: migrated (applied nothing · rerouted todo · reconciled 3 todo)`). Migrations take a session-level advisory lock, so they run on a direct connection: `DIRECT_URL` when set (Prisma's convention), and a database URL that goes through a transaction pooler is refused. The handlers refuse to serve (503 `NotMigrated`) until `migrate()` has run for the current schema and rules. Every run also runs `engine.reconcile()`, which compares your tables with clientdb's last synced copies and syncs any difference, such as rows inserted by seed scripts before the triggers from step 7 existed. In development, if rows written outside clientdb were missed, `clientdbHandler` warns on its first request: `clientdb: 3 todo rows are not tracked (written outside clientdb, …)`.

### 6. The client

```ts
// src/sync/db.ts
"use client";
import { createDatabaseClient, indexedDb } from "@clientdb/client";
import { schema } from "./schema";

export const db = createDatabaseClient({
  schema,
  storage: indexedDb(), // keeps data and unsent changes on the device; tabs share one connection
});
```

The client syncs over HTTP against `/api/sync` (the default `url`): on load, on focus and when back online, after writes, and on an interval. A module-level `db` is safe, because it does no IO until it is first used in the browser.

```tsx
// src/app/providers.tsx
"use client";
import { DatabaseProvider } from "@clientdb/react";
import { Spinner } from "@/components/spinner";
import { db } from "@/sync/db";

export function Providers({ children }: { children: React.ReactNode }) {
  return (
    <DatabaseProvider db={db} ready="critical" fallback={<Spinner />}>
      {children}
    </DatabaseProvider>
  );
}
```

With a `ready` prop, `DatabaseProvider` renders `fallback` until those models are usable (from IndexedDB or the network), so components don't need to call `db.$ready()` themselves.

```tsx
// src/components/todos.tsx
"use client";
import { live, useLive } from "@clientdb/react";
import type { EntityOf } from "@clientdb/client";
import { db } from "@/sync/db";
import type { Schema } from "@/sync/schema";

type Todo = EntityOf<Schema, "todo">;

// live() tracks every field and relation read while rendering: title, done and author stay current.
const TodoRow = live(({ todo }: { todo: Todo }) => {
  return (
    <li>
      {todo.done ? "✓" : "○"} {todo.title} · {todo.author.name}
    </li>
  );
});

export function Todos({ projectId }: { projectId: string }) {
  const todos = useLive(() => {
    return db.todo.where({ projectId }).orderBy("createdAt", "desc").limit(50).all;
  });

  return todos.map((todo) => {
    return <TodoRow key={todo.id} todo={todo} />;
  });
}
```

`useLive` runs its function on every render, so it always sees the current props (no dependency array), and re-renders the component only when the result changes. It tracks only what its function reads: here, which todos are in the list. Reading `todo.title` or `todo.author.name` in `Todos` itself would not be tracked, and the row would keep showing its first value (e.g. the old title after a teammate renames the todo). Read per-row data inside a `live()` component, or inside `useLive`. In development, such untracked reads during render log a warning: `clientdb: todo.author read during render outside useLive()/live(); this component won't update when it changes`.

```tsx
// writes: optimistic, then confirmed by the server
await db.todo.get(todoId)!.update({ done: true }).confirmed;
```

On sign-out, call `await db.$clear()` to delete the local data and unsent writes.

### 7. Keep writes made outside clientdb in sync

Server actions, tRPC routers, webhooks and scripts keep writing with Prisma (or raw SQL) as before. Add the generated Postgres triggers once, as a Prisma migration:

```bash
npx clientdb-prisma triggers > prisma/migrations/20261202_clientdb_triggers/migration.sql
npx prisma migrate dev
```

The triggers record the ids of changed rows in a queue, in the same transaction as the write, so write code needs no clientdb calls:

```ts
// src/app/actions.ts
"use server";
import { requireUserId } from "@/lib/auth"; // your auth library
import { prisma } from "@/lib/prisma";

export async function createProject(name: string) {
  const userId = await requireUserId();
  await prisma.project.create({
    data: { name, members: { create: { userId, role: "admin" } } },
  });
}
```

Other clients see the new project on their next sync (on focus, every 30 s while the tab is visible, or at once with `live: true`). The tab that called the action can wait for it with `$action`, which runs the function and then syncs:

```tsx
// src/app/NewProjectButton.tsx
"use client";
import { createProject } from "@/app/actions";
import { db } from "@/sync/db";

export function NewProjectButton() {
  return <button onClick={() => db.$action(() => createProject("Launch"))}>New project</button>;
}
```

 Regenerate the triggers migration when you add a synced model. Apps that can't use triggers report changed ids themselves with `engine.changed(...)` (see [Prisma](#prisma)).

---

## Schema and relations

Without Prisma, define the schema in TypeScript. With Prisma, `fromPrisma` builds the same structure for you.

```ts
// src/sync/schema.ts
import { model, schema, t } from "@clientdb/schema";

const user = model("user", { id: t.id(), name: t.string() }, { load: "eager:critical" });
const project = model("project", { id: t.id(), name: t.string() }, { load: "eager:critical" });
const member = model(
  "member",
  { id: t.id(), projectId: t.uuid(), userId: t.uuid(), role: t.enum(["member", "admin"]).default("member") },
  { load: "eager:critical" },
);
const todo = model(
  "todo",
  {
    id: t.id(),
    projectId: t.uuid(),
    authorId: t.uuid(),
    assigneeId: t.uuid().nullable(),
    title: t.string(),
    done: t.boolean().default(false),
    isPrivate: t.boolean().default(false),
    createdAt: t.timestamp().default(() => {
      return Date.now();
    }),
  },
  { archivable: { retain: "forever" }, indexes: [["projectId", "createdAt"]] },
);
const comment = model("comment", { id: t.id(), todoId: t.uuid(), body: t.string() }, { load: { partial: ["todoId"] } });

export const appSchema = schema({ user, project, member, todo, comment }, (relations) => [
  relations.belongsTo(member, "userId", user, { as: "user", inverse: "memberships" }),
  relations.belongsTo(member, "projectId", project, { as: "project", inverse: "members", owned: true }),
  relations.belongsTo(todo, "projectId", project, { as: "project", inverse: "todos", onDelete: "cascade" }),
  relations.belongsTo(todo, "authorId", user, { as: "author", inverse: "todos" }), // non-null FK → onDelete restrict by default
  relations.belongsTo(todo, "assigneeId", user, { as: "assignee", inverse: "assignedTodos" }), // nullable FK → onDelete setNull by default
  relations.belongsTo(comment, "todoId", todo, { as: "todo", inverse: "comments", owned: true }),
]);
```

- **Fields:** `t.id()` (generated client-side as UUIDv7 when omitted), `t.string()`, `t.uuid()`, `t.number()`, `t.boolean()`, `t.timestamp()` (epoch milliseconds), `t.enum([...])`, `t.json<T>()`. Modifiers: `.nullable()`, `.default(value | () => value)`, `.indexed()`. Every foreign key is indexed automatically.
- **Relations** are declared once as edges between model objects. `as` is the to-one property on the child (`todo.project`); `inverse` is the collection on the parent (`project.todos`). Names that collide with a field or another relation are compile-time errors.
- **Delete behaviour:** `onDelete: "restrict" | "setNull" | "cascade"`. The default is `setNull` for nullable foreign keys and `restrict` otherwise.
- **Owned relations** (`owned: true`, requires a non-null foreign key) mean the child lives and dies with its parent: deletes cascade, undo restores the subtree, archive state is inherited, and the child inherits the parent's read access unless `owned: { inheritAccess: false }`. Owned children whose read rule is exactly `parent.canRead()` are re-tagged in bulk when the parent's access changes.
- **Load strategies** (`load`):
  - `eager:critical`: in the first bootstrap phase.
  - `eager` (default): streamed after the critical models.
  - `lazy` / `onDemand`: fetched as a whole the first time the collection is read.
  - `{ partial: ["todoId"] }`: fetched per key the first time it's read.
  - `local`: not synced.
- **Other options:** `archivable: { retain }` adds `archivedAt`/`archivedBy` and enables archiving; `sync: false` makes a model server-only; `idFrom` and `updatedAt` are used by Prisma mappings.

### Custom classes

Entity classes are generated at runtime from the schema, with field accessors and relations on a shared prototype and rows stored compactly as arrays. Extend them with ordinary classes:

```ts
// src/sync/db.ts
"use client";
import { Model, createDatabaseClient, indexedDb } from "@clientdb/client";
import { appSchema } from "./schema";

class Todo extends Model(appSchema, "todo") {
  get isOpen() {
    return !this.done && !this.isArchived;
  }

  rename(title: string) {
    return this.update({ title });
  }
}

export const db = createDatabaseClient({ schema: appSchema, storage: indexedDb(), models: { todo: Todo } });

// Optional: make relations return your classes everywhere (project.todos → Todo[])
declare module "@clientdb/client" {
  interface Register {
    schema: typeof appSchema;
    models: { todo: Todo };
  }
}
```

Instances are created by the client (`db.todo.create(...)`), never with `new`. Getters on custom classes are reactive like everything else.

---

## Prisma

schema.prisma stays the source of truth: models, fields, nullability, defaults, ids and relations come from it, and the tables stay Prisma's.

**Why a generator.** The model metadata inside Prisma Client lacks nullability, ids, defaults, referential actions and native types, and `@prisma/internals` is a heavy, unstable dependency. The `clientdb-prisma` generator runs with `prisma generate` and writes Prisma's official DMMF as plain `as const` data, exported as `prismaModels`. That data is safe to import in the browser and has literal types, so `fromPrisma` infers a fully typed schema. Nothing else is generated: entity classes are still built at runtime.

**`fromPrisma(prismaModels, options)`**

| Prisma | clientdb |
|---|---|
| model `TodoComment` | model key `todoComment` (camelCase, like Prisma Client) |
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
| `@@id([a, b])`, or `@id` on another field | derived `id` = key fields joined with `\|` (e.g. `` `${projectId}\|${userId}` ``); key fields can't be updated |
| relation with `fields: [fk]` | `belongsTo` edge; the back-relation becomes the inverse |
| `onDelete: Cascade / SetNull / other` | `cascade` / `setNull` / `restrict` (defaults as in Prisma) |

Options, all typed against your Prisma models (typos are compile errors):

- `exclude: ["AuditLog", …]`: models that never sync. Relations into them are dropped; the foreign key stays a plain field. Auth models (`Session`, `Account`, `Verification`, `VerificationToken`) are excluded by default; `include: ["Account"]` syncs one anyway.
- `omit: { Model: ["field"] }`: columns that never leave the server. They keep their database defaults when clients insert. A `/// @clientdb.omit` comment above a field in schema.prisma does the same.
- `sync: { Model: ["field"] }`: columns whose names look secret (they match `token`, `secret`, `hash`, `password`, `salt` or `key`) that are fine to send to clients. Every such column must be in `omit` or `sync`, otherwise `fromPrisma` fails, with a type error and at runtime, naming each one. So a new `apiToken` column never reaches browsers by accident.
- `owned: ["Child.relation"]`: owned relations.
- `load: { Model: strategy }`.

The engine's own Prisma models (`clientdb_*` tables) are always skipped.

**Storage on Prisma's tables.** `fromPrisma` records each model's table, columns and native types inside the schema, so `createEngine({ schema, permissions, database })` needs nothing else. Client writes go straight into Prisma's tables, with typed parameter casts, `@updatedAt` and composite keys handled. Each synced row has a metadata row in `clientdb_row` (revision, routing groups, last synced value); the app's tables are never altered. Tests check that `prisma migrate diff --exit-code` reports no drift after the engine has run.

**Writes made outside clientdb.** Writes the app makes itself (Prisma Client, raw SQL, scripts, other services) reach clients in three ways:

- **Postgres triggers (the default).** `npx clientdb-prisma triggers > prisma/migrations/20261202_clientdb_triggers/migration.sql`, then `npx prisma migrate dev`. Statement-level triggers on each synced table record the changed ids in a queue (`clientdb_changes`), in the same transaction as the write. They catch Prisma (nested writes and `*Many` included), raw SQL, other services and `ON DELETE CASCADE`, and write code needs no clientdb calls. The engine drains the queue on the next pull or push, or immediately with `engine.start()`. Prisma still runs all DDL, and `migrate diff` reports no drift. Regenerate the migration when you add a synced model.
- **`await engine.reconcile()` (the safety net).** It compares your tables with clientdb's last synced copies and syncs the differences, including inserts and deletes. `engine.migrate()` runs it on every run, and you can also run it from a cron.
- **`await engine.changed({ project: [project.id], member: memberIds })` (explicit).** For apps that don't install the triggers. The keys are typed clientdb model keys; for composite keys, pass the derived id. Called inside a transaction, it commits or rolls back with the app's write; otherwise `engine.reconcile()` catches what a crash loses.

Either way, only ids are needed:

- The "before" state comes from the last synced value in `clientdb_row`, so move-ins, move-outs and membership changes are computed exactly as for client writes.
- When a parent is deleted, rows Postgres removed by `ON DELETE CASCADE` or nulled by `SET NULL` are found and synced too.
- After a bulk SQL backfill above `resyncInvalidateThreshold`, clients get one `invalidate` instead of per-row actions. `engine.resync(model)` forces a full re-send of a model; `engine.resync()` without a model does it for every synced model.
- Without triggers, rows written outside clientdb stay invisible or stale until `engine.changed(...)` or `engine.reconcile()` picks them up. `engine.untracked()` lists them per model, and `clientdbHandler` warns about them on its first request in development (`warnUntracked`, default on unless `NODE_ENV` is `production`).

**`engine.migrate()` with Prisma**:

- The first run adopts every existing row, about 2 s for 20k rows. Later runs reconcile, adopting rows written outside clientdb that the triggers didn't capture (e.g. seeds run before the triggers existed); `MigrateResult.reconciled` counts them per model.
- Later runs re-route models whose fields (from a `prisma migrate`) or permission rules changed.
- It runs no DDL on your tables. Clients built with the old schema get `SchemaOutdatedError`.
- Until it has run against the current schema and rules, the sync route answers `503` with code `NotMigrated` ("refusing to serve clients … Run `await engine.migrate()` and retry"), so run it in every deploy.
- Upgrading an existing app: re-run `npx clientdb-prisma models` and migrate, to get the engine's newer tables such as `clientdb_changes` (the triggers' queue).

The test fixture is ShareKit's real schema, permissions and integration tests in `packages/prisma/test/sharekit`.

---

## Server engine and permissions

Permissions live in one file per model, merged by `definePermissions` (see the [quickstart](#3-permissions-server-only)). Each file describes one model:

```ts
// src/sync/permissions/todo.ts
import { $, rules } from "./base";

export const todoRules = rules("todo", {
  read: (todo) => { return …; },                     // which viewers receive the row
  create: { when: (todo) => { return …; }, enforce: { authorId: $.viewer.id } },
  update: { when: (todo) => { return …; }, fields: ["title"] | { title: true, isPrivate: (todo) => { return …; } } },
  delete: { when: (todo) => { return …; } },
  archive: { when: (todo) => { return …; } },        // archive and unarchive
  validate: async ({ operation, before, after, viewer, db }) => { return null | "error message"; },
});
```

- `createRules(schema, { viewer, groups })` creates `$` and `rules` once, typed against your schema. `viewer` names the model whose rows are users (default `"user"`). `rules.fn(model, fn, { name? })` defines a reusable condition; its parameter type is inferred from the model name.
- `definePermissions(modelRules)` merges the rule sets of a module (`import * as modelRules from "./models"`) or a list. It fails if two files define the same model. Outside production it is strict: a model with no rules is an error that names it. `rules("auditLog", "server-only")` says a model never syncs; `{ strict: false }` lets models without rules silently not sync.
- Models without a `read` rule never sync, and a missing write rule means that operation is refused.
- `update.when` must hold for the row before **and** after the change, so nobody can move a row out of their own reach or into someone else's.
- `fields` restricts which fields may change; a function value adds a rule for that field.
- `enforce` lists fields that must equal a value: `$.viewer.id` or a literal such as `"open"`. It applies to every row the viewer creates and to updates that change those fields. A write with another value is rejected with `Forbidden` naming the field, e.g. `todo.authorId must equal the viewer's id`. Permissions only check; they never fill in or overwrite data, so the client passes the value itself: `db.todo.create({ projectId, title, authorId: db.$viewerId! })`. For anything more flexible ("the author, or an admin") write the condition in `when` with `todo.authorId.is($.viewer.id)`.
- `validate` runs arbitrary async checks (aggregates, uniqueness) in the write transaction.

**Rule language** (fully typed through your relations):

- `row.field.is(value | $.viewer.id)`, `.isNot`, `.in([...])`, `.notIn`, `.isNull()`, `.notNull()`; boolean fields can be used directly (`[todo.done, …]`) or compared (`todo.isPrivate.is(false)`).
- `row.relation.field…` follows to-one relations; `row.collection.some((child) => { return …; })` expresses membership through child rows.
- `$.anyOf({ author: …, shared: [a, b] })` is "or" with labeled branches: each key is one branch, and an array value means all of its conditions must hold. Labels appear in `explain()` and in errors, e.g. `Forbidden: todo.update (author: no, editor: no)`.
- `$.all(a, b)` and `$.any(a, b)` are the unlabeled "and" and "or". `$.not(…)` exists only for whole-rule deny rules (see below).
- `$.public` (visible to everyone, including anonymous read-only sessions) and `$.authenticated` (every signed-in viewer).
- `row.relation.canRead()` reuses another model's read rule, and `canRead({ except: ["author"] })` reuses it without some labeled branches.
- `rules.fn("project", fn, { name: "project.admin" })` gives a condition a stable group name.
- `$.viewer.row.field` compares the viewer's own fields with literals, e.g. `$.viewer.row.role.in(["staff"])`.

**How rules become groups** (see [Groups and routing](#groups-and-routing)):

- `project.members.some((member) => { return member.userId.is($.viewer.id); })` compiles to a group per project. A membership filter such as `member.role.is("admin")` compiles to a separate group kind, so promotion and demotion are group deltas.
- `row.id.is($.viewer.id)` and `row.userId.is($.viewer.id)` compile to per-user groups.
- Viewer-row filters compile to groups computed from the viewer's own row.
- `$.public` compiles to one global group, and so does `$.authenticated` (for signed-in viewers only).

Write rules are checked by the rule interpreter in the write transaction. They are not routed, so they can use anything the language expresses.

**Deny groups.** A read rule like this compiles to a per-user deny tag: the row is withheld from blocked users even when another branch allows it. Blocking and unblocking cause move-out and move-in.

```ts
read: (project) => {
  return $.all(
    $.not(project.blocks.some((block) => {
      return block.userId.is($.viewer.id);
    })),
    isMember(project),
  );
},
```

**Explicit groups** are the escape hatch for logic outside the routable language:

```ts
// src/sync/permissions/base.ts
export const { $, rules } = createRules(schema, {
  viewer: "user",
  groups: {
    auditors: {
      members: async (userId, db) => {
        const user = await db.get("user", userId);
        return user?.auditor ? ["*"] : [];
      },
      affects: {
        // which writes change whose membership ("*" = all viewers)
        user: (row) => {
          return row.id as string;
        },
      },
    },
  },
});

// in a rule:   $.all(todo.isPrivate.is(false), $.group("auditors"))   or anchored:   $.group("projectGuests", project.id)
```

**What the compiler rejects, and why.** Every read rule must be routable: the engine has to decide which viewers see a row from the row's own data and the viewer's memberships, without evaluating rules per viewer. Rules are rejected with `AccessCompileError` at engine creation when:

- **A branch combines two viewer access paths**, e.g. member of the project *and* author of the todo in one branch (`[isMember(todo.project), todo.authorId.is($.viewer.id)]`). That would need an intersection of groups. Split it into separate `$.anyOf` branches or use an explicit group.
- **A viewer comparison is anything other than equality with `$.viewer.id`** (no `isNot($.viewer.id)`, no ordering). Viewer-row filters must compare the viewer's own fields with literals.
- **A membership row is filtered by something other than its own fields**, or by viewer-dependent values.
- **A negation is anything other than a whole-rule deny of a single-condition membership**, i.e. `$.all($.not(…), …)`. `$.not($.public)` and negated explicit groups are rejected too. Comparing a field with a value (`todo.isPrivate.is(false)`) is not a negation.
- **A read branch has no viewer condition**, e.g. `read: (todo) => { return todo.isPrivate.is(false); }` or `read: (user) => { return user.deletedAt.isNull(); }`. That would let every signed-in user read the row (on Prisma tables, every user of the app). Write `$.all($.authenticated, todo.isPrivate.is(false))` if that is intended, or `$.public` to include anonymous sessions.
- **One group name is used for two different access paths.** For example, a `rules.fn` named `"project.staff"` that returns `$.any(member.role.is("member"), member.role.is("admin"))`; write `member.role.in(["member", "admin"])` instead.
- **`canRead()` references are cyclic**, or a relation is unknown.

**Server-side mutators** (optional, non-optimistic): `createEngine({ mutators: { archiveProject: { validate, run: async (api, args) => { await api.apply(operation); } } } })`, called from clients with `db.$call("archiveProject", args)`. They run in one transaction with permission checks; `api.asSystem()` applies operations without them. Results arrive through sync.

**Engine options:**

- `schema`, `permissions`, `database`: a Postgres URL or a `pg.Pool` (default `DATABASE_URL`, logged once). The engine opens a URL's pool on first use (5 connections on serverless hosts) and, in development, keeps one engine per database across hot reloads. A schema built with `fromPrisma` carries its Prisma table mapping; a TypeScript schema uses engine-owned `m_<model>` tables.
- `directUrl`: the direct (non-pooled) connection `migrate()` uses for its session lock (default `DIRECT_URL`); a pooler URL is refused.
- `snapshotStore`, `rowLevelSecurity`, `migrations`, `mutators`.
- `resyncInvalidateThreshold`: above it, bulk changes send `invalidate`.
- `bulkInherit`: set-based re-tagging, default true.

Server-side helpers:

- `engine.systemWrite(operations, { tenant })` writes without permission checks (seeding, jobs); `tenant` is only needed on engine-owned tables with several tenants.
- `engine.changed({ todo: [todo.id] })` reports rows changed outside clientdb, for apps without the triggers; `engine.reconcile()` finds and syncs any that were missed.
- `engine.resync(model)` announces bulk SQL changes; `engine.resync()` does it for every synced model.
- `engine.untracked()` lists rows written outside clientdb that clients never receive (Prisma tables without triggers); `engine.reconcile()` and `engine.migrate()` adopt them.
- `engine.idle()` waits until the outbox is drained (useful in tests).
- `await engine.close()` stops the engine and closes the pool it opened (also `await using engine = createEngine(…)`).
- `npx clientdb migrate src/sync/engine.ts` runs `migrate()` on the module's engine, prints the result and exits.

**Testing.** `createTestClient(schema, { seed, latencyMs })` from `@clientdb/client/testing` returns `{ db, server, setOnline }`: a client wired to an in-memory server that starts with the seeded rows, with simulated latency and offline periods for demos. `testEngine({ schema, permissions, database })` from `@clientdb/server/testing` returns an engine that is migrated and started, with a tenant of its own, `connect(viewer)` for clients, and typed `system.<model>.create/update/delete` writes that resolve once connected clients received them:

```ts
import { testEngine } from "@clientdb/server/testing";

const testing = await testEngine({ schema, permissions, database: process.env.TEST_DATABASE_URL });
const bob = await testing.connect("bob");
await testing.system.member.update("member-bob", { role: "admin" });
expect(bob.db.todo.count).toBe(2);
```

---

## Client API

Models are properties of the client (`db.todo`). Everything that belongs to the client itself starts with `$` (`db.$ready()`, `db.$undo()`), so it never collides with a model name.

```ts
import { db } from "@/sync/db"; // or createDatabaseClient({ schema, sync: false }) for tests and custom setups

// Reads (synchronous and reactive)
db.todo.get(todoId);                                  // entity | undefined
db.todo.all; db.todo.count; db.todo.first; db.todo.isEmpty;
db.todo.where({ projectId, done: false, createdAt: { gte: weekAgo } })  // equality, arrays ("in"), ranges (gt/gte/lt/lte)
  .orderBy("done").orderBy("createdAt", "desc")       // later orderBy calls are tie-breakers
  .limit(20).all;                                     // live, maintained incrementally while observed
db.todo.where((todo) => {                             // predicates: re-run on change (not incremental)
  return todo.title.includes("bug");
});
todo.project.name; project.todos.count; todo.assignee?.name;   // typed relations (indexed)
todo.comments.all; todo.comments.isLoading;          // partial/lazy models fetch on first read
await todo.comments.preload();                       // optional: fetch early, e.g. on hover
db.todo.archived; db.todo.includeArchived();
db.$viewer?.name;                                     // the signed-in viewer's own row, verified by the server

// Writes (optimistic; each returns a TransactionHandle: id, status, sent, confirmed, rejection)
const todo = db.todo.create({ projectId, authorId: db.$viewerId!, title: "New" }); // pass every field; rules check them
await todo.update({ title: "Renamed" }).confirmed;
todo.title = "Draft"; todo.isDirty; todo.dirtyFields; todo.save(); todo.revert();  // assign, then save or revert
db.$transaction(() => {                                        // one atomic server transaction
  todo.update({ done: true });
  db.comment.create({ todoId: todo.id, body: "Done" });
});
todo.archive(); todo.unarchive(); todo.isArchived;
const { undoable } = todo.delete();                  // hard delete, cascades owned children
await todo.delete({ ensureUndoable: true });               // first fetch owned children not on the device, so undo is complete
await db.$action(() => createProject("Launch"));     // run a server action, then sync; resolves to its result

// Undo / redo (local history of this client's transactions)
db.$undo(); db.$redo(); db.$canUndo; db.$canRedo;
db.$undoGroup(() => { … });                           // several transactions as one undo step
```

- **Undo** sends inverse transactions; undoing a hard delete restores the subtree with the original ids. A field someone else changed in the meantime is left alone and reported in `UndoResult.skipped`. Rejected transactions leave the undo stack.
- **Saving** is explicit by default; `autoSave: "microtask"` saves field assignments automatically. Writes are batched per microtask; `db.$flush()` sends them now.
- **Readiness:** `await db.$ready("critical" | "all")` starts the client if needed and resolves when those models are usable, from IndexedDB or the network. It is safe to call more than once; with `DatabaseProvider` you rarely need it.
- **Rejected writes** are never silent. A rejection undoes its optimistic changes, rejects `handle.confirmed` with a `TransactionError`, and calls `onTransactionError` and every `db.$onTransactionError(listener)` (React: `useTransactionErrors(listener)`). When nothing handles it (no handler or listener, `confirmed` never awaited), it is logged: always in development, `Forbidden` and `Validation` in production too.
- **Other client state:** `db.$status`, `db.$pendingCount`, `db.$lastSyncId`, `db.$groups`, `db.$clientId`. `await db.$clear()` deletes local data and pending writes (call it on sign-out).
- **Queries** are interned by spec while observed and released when nothing observes them. Without `orderBy`, the order is unspecified.
- **Anonymous sessions:** with `anonymous: true` on the handler, a request whose `viewer` callback returns `null` gets a read-only session that sees only `$.public` rows.

**Reactivity:**

- **Default, built-in signals:** fine-grained and lazily allocated per field, collection and relation. From `@clientdb/react`:
  - `useLive(() => …, deps)` re-renders only when the result changes. It tracks what the function reads, not what the component reads afterwards from the returned entities.
  - `live(Component)` tracks every read during the component's render (like MobX `observer`) and memoizes it on its props. Use it for components that render entity fields and relations, e.g. list rows.
  - In development, a field or relation read during render outside both logs a one-time warning, because that component won't update.
  - `DatabaseProvider` (see the [quickstart](#6-the-client)) gives `useLive` and `live` the client's reactivity; with a `ready` prop it renders `fallback` until the client is ready.
- **Outside React:** `import { computed, effect } from "@clientdb/client"`. `computed(() => { return … }).get()` reads a derived value, and `effect(() => { … })` re-runs when what it read changes and returns a stop function. With MobX, import them from `@clientdb/mobx` instead; in development, mixing the two warns once.
- **MobX:** `createDatabaseClient({ schema, reactivity: mobxReactivity(mobx) })` makes every entity field, relation, collection, status and dirty flag observable. Wrap components in `observer()` and read data directly. Don't use `useLive` inside `observer` components; it throws. Types are identical with either reactivity.

---

## Sync modes

| | Socket-free (default) | Live (`live: true`) |
|---|---|---|
| Server | `clientdbHandler` in Next.js, or `createFetchHandler(engine, { viewer })` on any fetch-standard runtime; no `engine.start()` | `createSyncServer(engine, { viewer })` on Node (HTTP + WebSocket `/live`); it starts the engine (`start: false` to do it yourself) |
| Delivery | on load, focus/visibility/online, after writes, every 30 s while the tab is visible (`syncIntervalMs`), `await db.$sync()`, or `db.$action(fn)` | pushed instantly; catch-up on reconnect |
| Writes | `POST …/pull` carries pending writes and pulls in one round trip | over the socket, resent after reconnect |

Both modes share the same log, so mixed deployments work (e.g. a WebSocket server plus serverless writers). `db.$sync()` also works in live mode. Concurrent `$sync()` calls coalesce.

**Credentials.** The server always gets the viewer from its `viewer` callback; the client never sends an id. There are three ways to authenticate requests:

- **Session cookie (default):** same-origin requests carry your auth library's cookie, and `viewer(request)` asks the library who it belongs to. The client needs no options.
- **Bearer token** (native apps, another domain): the client passes `token: () => { return getToken(); }`, and the server verifies it with `viewer: verifyJwt({ jwks, issuer, viewer: (claims) => { return claims.sub; } })` from `@clientdb/server`.
- **Short-lived sync tokens** (a live server on another host): the handler option `tokens: { secret: process.env.CLIENTDB_SECRET }` adds `GET …/token`, and a client with `live: { url: "wss://…" }` fetches and refreshes the token by itself.

**Endpoints:**

- `GET /bootstrap[?models=a,b]` (NDJSON)
- `POST /pull`, with `{ protocol: 2, clientId, since, knownGroups, transactions? }`, answered with NDJSON messages: `meta`, `actions`, `end` (with confirmations and rejections), or `reset` if the client is ahead of the server
- `POST /push`
- `GET /partial?model=&field=&key=`
- `GET /token` (only with the `tokens` handler option)
- `WS /live` (live mode only)

Rows travel as arrays in schema field order; the full message catalogue is `spec/protocol.md` and `spec/protocol.schema.json`. A client speaking another protocol version gets `ProtocolMismatch`; one built against another schema gets `SchemaOutdatedError`. Either way it should reload.

`createDatabaseClient` options:

- `schema`;
- `url` (default `"/api/sync"`; relative URLs resolve against the page), `token` (a function returning a token, sent as `Authorization: Bearer …` over HTTP and as `?token=` on the WebSocket; same-origin cookies also work; servers read it with `requestToken(request)`);
- `storage` (multi-tab coordination turns on automatically with it);
- `live` (`true`, or `{ url }` for a live server on another host), `sync: false` (no network: tests and custom setups), `syncOnLoad` (default true), `syncOnFocus` (default true unless `live`), `syncIntervalMs` (default 30 000 while the tab is visible, unless `live`; `false` turns it off), `pushOnWrite` (default true);
- `reconnect: { minDelayMs, maxDelayMs }`, `onError` (network or storage errors; the client keeps retrying and `db.$status` shows `offline` or `outdated`);
- `models`, `reactivity`, `autoSave`, `undoLimit`, `onTransactionError`.

`db.$ready("critical" | "all")`, `db.$status`, `db.$role` (`"leader" | "follower"`), `db.$reconnectNow()`, `db.$close()`.

**Inline sequencing:** `inlineSequencing` defaults to true in all handlers; that's what makes serverless work without a background process. With a dedicated `engine.start()` process, you may set it to false.

---

## IndexedDB and multi-tab

- **`storage: indexedDb()`.** It needs no options: data is kept per viewer automatically.
  - **What's stored:** server-confirmed rows with revisions and groups, the sync position, the last verified viewer, and an outbox journal with one durable record per transaction.
  - **On reload:** the client starts offline-first, `db.$ready()` resolves from disk, and the client resumes from its sync id. Unsent writes are re-applied and resent; the server deduplicates them.
  - **Another viewer:** if the server reports a different viewer than the stored one, the client deletes the local data and loads the new viewer's data. `await db.$clear()` deletes it on demand, e.g. on sign-out on a shared computer.
  - **Schema changes:** if a model's shape changed, only that model's rows are dropped and refetched (`GET …/bootstrap?models=…`).
  - **Layout:** fixed (it doesn't depend on the schema). Swift uses the same logical layout in SQLite.
- **Multi-tab** is automatic whenever `storage` is set. Every tab writes its transactions to the shared outbox journal, so they are durable as soon as they are made. One tab is elected leader with Web Locks; it owns the connection and the stored rows (`db.$role` tells which). It sends what the journal holds and broadcasts server packets to the other tabs over `BroadcastChannel`. Followers' `db.$sync()` calls go through the leader, and leadership moves when the leader closes.

---

## Postgres and Neon

- No logical replication, no `LISTEN/NOTIFY` requirement, no extensions: the engine uses an outbox table, sequences and advisory locks. It works on Neon, including scale-to-zero and branch restores, and on any managed Postgres.
- **Serverless (Vercel and similar):**
  - Use the Node.js runtime (the default for route handlers; `pg` needs TCP). The engine sizes its pool for serverless (5 connections) when it opens one from a URL.
  - Request-time locks are transaction-scoped, so a transaction-mode pooler (Neon's pooled URL, PgBouncer) works.
  - `engine.migrate()` (session advisory lock) uses `DIRECT_URL`, and refuses a pooled URL. Run long-running WebSocket servers over a direct connection too.
- **Cost per write transaction:** the app's rows plus one outbox row, moved to the log by the sequencer. On Prisma tables, there is also one `clientdb_row` upsert per synced row, and writes made outside clientdb add roughly one `clientdb_changes` insert per changed row (done per statement by the triggers).

## Migrations

**Engine-owned tables:**

- `createEngine({ migrations: [migration(1, { name, sql, run, resync: ["todo"] })] })`, then `await engine.migrate()` at deploy.
- Migrations run once, under a lock, each in its own transaction. Changing the schema without a migration is refused.
- `resync` announces bulk SQL changes: clients get per-row actions, or a model invalidation above `resyncInvalidateThreshold`.
- Changed permission rules re-route the affected models online, and viewer memberships are recomputed when group kinds change.
- Clients with the old schema hash must reload.

**Prisma tables:** use `prisma migrate` for all DDL, including the generated triggers migration (regenerate it with `npx clientdb-prisma triggers` when you add a synced model). Then run `engine.migrate()`, which reconciles rows, re-routes changed models and applies any data-only clientdb migrations.

---

## Limits

- **Not on npm yet.** Consume from source (see [Install](#install)). The license is not decided yet.
- **One engine tenant on Prisma tables.** Tenancy inside the app comes from your rules. Row-level security applies to engine-owned tables only.
- **Rejected by `fromPrisma` with clear errors:**
  - non-String ids;
  - composite foreign keys;
  - `@map` on enum values;
  - `Bytes` and unsupported types (omit them);
  - database-computed defaults (`autoincrement()`, `dbgenerated()`) on fields clients create. Omit the field, or exclude the model.
- **`fromPrisma` has no `archivable` option.** With Prisma, model soft deletes as normal fields (e.g. `deletedAt`).
- **Without the triggers migration, writes made outside clientdb don't sync** until `engine.changed(...)` reports them or `engine.reconcile()` (also run by `engine.migrate()`) finds them; `clientdbHandler` warns about them in development.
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
yarn workspace @clientdb/prisma generate # Prisma fixture client + prismaModels (needed by typecheck, prisma tests, bench:prisma)
yarn typecheck
yarn test          # server and Prisma tests need Postgres: CLIENTDB_TEST_PG=postgres://… (skipped when unset)
yarn bench         # client benchmarks; compare with bench/baseline/legacy-core.results.ndjson
yarn bench:server  # server benchmarks (Postgres)
yarn bench:prisma  # ShareKit schema: engine-owned tables vs Prisma-managed tables
yarn web dev       # the website and docs (Next.js, web/), on http://localhost:3000
yarn web build
```

The website and documentation live in `web/`: a Next.js App Router app whose docs are MDX files in `web/content/docs/`. Its components and theme are ported from sharekit's design system (`web/ui/`).
