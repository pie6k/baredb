# @clientdb/prisma

## 0.8.1

### Patch Changes

- Updated dependencies [13e1589]
  - @clientdb/server@0.8.1
  - @clientdb/schema@0.8.1

## 0.8.0

### Minor Changes

- 4830812: Claims are declared values, not a record on the schema. Breaking.
  
  - Declare each claim once, in a file the server and the client both import: `declareClaim("staff")` is yes or no, `declareClaim("currentTeam").uuid()` holds a UUID, `.string()` any text. The name is the claim's id on the wire and in tokens.
  - The session callback sets a value by calling the claim: `claims: [staffClaim(isStaff), currentTeamClaim(teamId)]`. Each call is typed by the claim's kind, and a UUID claim refuses a value that isn't one. A claim left out is `false` or `null`.
  - Rules read claims with `$.claim(…)`: `$.claim(staffClaim)` is a condition, and `tag.teamId.is($.claim(currentTeamClaim))` compares a column (or a membership row inside `some()`) with the claim's value. `enforce: ($) => ({ teamId: $.claim(currentTeamClaim) })` works too.
  - The engine learns claims from the rules that read them. Two claims of one name with different kinds are refused, and so is a session setting a claim whose kind differs from the one the rules read.
  - Clients read `db.$session.claim(currentTeamClaim)`, typed by its kind. Swift: `let currentTeamClaim = Claim("currentTeam").uuid()` and `db.session.claim(currentTeamClaim)`.
  
  Breaking, from 0.7.0: the `claims` option of `createSchema` and `fromPrisma`, the `claim.*` builders, `$.claims.<name>`, `claims: { name: value }` in sessions, `db.$session.claims` and Swift's `isGranted`, `value(of:)` and `values(of:)` are removed. `claim.idOf`, `idsOf`, `strings` and list values are gone: use `.uuid()` or `.string()`. The protocol's session `claims` map is unchanged, except that a value is never a list.

### Patch Changes

- Updated dependencies [4830812]
  - @clientdb/schema@0.8.0
  - @clientdb/server@0.8.0

## 0.7.0

### Minor Changes

- 7a4fd70: Claims can hold values, such as the team a host shows, and are declared in the schema.
  
  - The schema declares each claim with its type: `createSchema(models, { claims: { staff: claim.boolean(), currentTeam: claim.idOf("team") } })` (also `fromPrisma(datamodel, { claims })`). `claim.string()`, `claim.strings()` and `claim.idsOf(model)` hold text or lists.
  - The session callback sets them: `claims: { staff: isStaff, currentTeam: teamId }`, typed from the schema. A claim left out is `false`, `null` or `[]`.
  - Rules read them explicitly: `$.claims.staff` is a condition, and `tag.teamId.is($.claims.currentTeam)` compares a column (or a membership row inside `some()`) with a claim's values. Nothing applies a claim on its own. `currentTeam` compares only with team ids, so `tag.name.is($.claims.currentTeam)` is a compile error. `enforce` takes claims too: `enforce: ($) => ({ teamId: $.claims.currentTeam })`.
  - A claim is whatever the session callback sets, and grants exactly what the rules using it say: check it in the callback, or check membership in the same rule.
  - Routing: a column compared with a claim names the token `claim:<name>|<value>`, routed like `user|<id>`. A membership compared with a claim gives its token only to sessions holding that value. When a claim changes on a live session, the device drops the old value's rows and receives the new value's.
  - The client reads `db.$session.claims.currentTeam`, typed. Swift: `db.session.isGranted("staff")`, `value(of:)` and `values(of:)`.
  
  Breaking: `declareClaim`, `$staff(…)` grants and `db.$session.hasClaim` are removed: declare claims in the schema, set them as `claims: { staff: true }`, and read `$.claims.staff` and `db.$session.claims.staff`. The protocol's session `claims` is now a map (`{ "staff": true, "currentTeam": "t1" }`).

### Patch Changes

- 5ea50d7: Devices' changes can run your own server logic in the same transaction.
  
  - `createEngine({ transaction })` opens the transaction a client's change is written in. `prismaTransaction(prisma, { timeoutMs, maxWaitMs, isolationLevel })` from `@clientdb/prisma` uses Prisma's interactive transactions on Prisma 5, 6 and 7, and maps Prisma's errors onto Postgres SQLSTATEs, so constraint violations are worded and conflicts retried as before.
  - `createEngine({ beforeCommit(writes, $) })` sees every row a client transaction wrote (`writes.of(model)`, typed by model, cascades included), before it commits, in the same transaction. It can write with `$.transaction` (your ORM's transaction client) or `$.sql`. Throwing refuses the whole transaction.
  - `$.afterCommit(work)` runs work once the transaction committed and never for one that rolled back. A failure is logged and never undoes the commit.
  - Decimal columns of Prisma-managed tables are read as text, exactly as stored, whichever driver runs the query.
- 78ede58: `fromPrisma` says which models sync one way or the other.
  
  - **Choosing models:** `sync: [...]` lists the models that sync, and no others (plus `serverOnly` ones). Without it, every model syncs but those in `exclude` and the auth models. `syncAuthModels` opts auth models in, replacing `include`, which only ever opted them in.
  - **Loud failures:** contradictory settings fail in types and at startup. That covers `sync` with `exclude` or `syncAuthModels`, an empty `sync`, a model in both `sync` and `serverOnly`, and options for a model that doesn't sync. An `include` option fails and names its replacements.
  - **clientdb's own tables:** models whose name starts with `Clientdb` or whose table is `clientdb_*` (an earlier version's leftovers) are never app models. Types and runtime agree: they never sync, whatever their ids, and naming them in an option is an error.
- e506354: `fromPrisma`'s types now refuse what it refuses at startup. Each error is on the offending entry and in the runtime's words.
  
  - **Options:**
    - `omit` and `notSecret` for a model that doesn't sync;
    - an empty `sync`;
    - a model in both `sync` (or `exclude`) and `serverOnly`;
    - a `viewer` that doesn't sync;
    - omitting a primary-key field;
    - restricting an id, a foreign key or an omitted field;
    - `load` on a `serverOnly` model;
    - omitted or restricted archive columns.
  - **schema.prisma:** fields that can't sync are a type error naming them until they are omitted:
    - `Bytes` and other unsupported types;
    - database-computed defaults;
    - enum values with `@map`;
    - implicit many-to-many relations;
    - composite foreign keys;
    - non-String ids;
    - models without a primary key.
  - **Calls without options:** `fromPrisma(prismaModels)` checks secret-looking columns and the schema too.
  - **`notSecret` at runtime:** fields the model doesn't have are now refused at startup, as the types already did.
- 658c4f1: `models.<Model>.unique` in `fromPrisma` now type-checks. It used to be accepted at runtime but refused by the types (TS2322).
  
  - Each key's fields are checked against the model's scalar fields. A relation field or a typo is refused on that element: `Upload has no scalar field "linkKey"`.
  - The unknown-option message now lists `unique` among the model options.
- 0274bb5: Refusals in the app's words.
  
  - **`defineMessages`:** `createEngine({ messages: defineMessages(schema, { conflict, forbidden, fallback }) })` words what devices are told when the server refuses a change.
    - `conflict` covers duplicates, by model and unique key (`tag: { "teamId,nameKey": "…" }`).
    - `forbidden` covers rule refusals, by model and operation.
    - `fallback` covers everything else, by code.
    - Models, keys and operations are typed, and checked when the module loads.
  - **Duplicates by key:** they are recognized through Postgres's catalog (the index's table and columns), never by index name. Without the index name, as with Prisma 5 and 6, the failed statement's model and the key columns in Postgres's detail are used.
  - **`TransactionRejected(code, message)`:** thrown from `beforeCommit`, it refuses with the app's message. `validate`'s messages also pass through as they are.
  - **Composite unique keys:** schemas declare them with the `unique` model option. Engine-owned tables get a unique index for each. `Field` has a `Unique` type flag, so `.unique()` fields count as keys too.
  - **Prisma:** the generator emits `@@unique` keys (`uniqueIndexes`, Prisma 5, 6 and 7), and `fromPrisma` reads them and `@unique` foreign keys, plus `models.<Model>.unique` for keys `schema.prisma` can't declare.
- Updated dependencies [5ea50d7]
- Updated dependencies [3da4f30]
- Updated dependencies [7a4fd70]
- Updated dependencies [a1dabc3]
- Updated dependencies [0b3d286]
- Updated dependencies [817ef77]
- Updated dependencies [c3e3181]
- Updated dependencies [0274bb5]
- Updated dependencies [f4a342a]
- Updated dependencies [dc470f7]
  - @clientdb/server@0.7.0
  - @clientdb/schema@0.7.0

## 0.6.3

### Patch Changes

- 44e18c8: `@clientdb/prisma` supports Prisma 5 and 6 as well as 7, with no workaround.
  
  - **Generator:** it speaks Prisma's generator protocol itself and depends on none of Prisma's packages, so a Prisma 5 or 6 app gets nothing of Prisma 7 installed. `prisma` is an optional peer dependency (5 or later).
  - **Prisma 5 input:** Prisma 5's DMMF is converted in its own module.
    - `@db.*` native types are read from the schema source, including every file of a multi-file schema.
    - `uuid(4)`-style default names read as `uuid()`.
  - **Without the generator:** `datamodelSubset(dmmf, { schema })` takes the schema source for a Prisma 5 DMMF, and says so when it's missing.
  - **Clear errors:** the generator stops with an error for a datasource that isn't PostgreSQL and for Prisma older than 5.
  - **Environment:** `npx clientdb setup` and `migrate` read `.env.local` and `.env` from the working directory, as the Prisma CLI does. Variables already set win.
- Updated dependencies [44e18c8]
  - @clientdb/server@0.6.3
  - @clientdb/schema@0.6.3

## 0.6.2

### Patch Changes

- Updated dependencies [f747ea0]
  - @clientdb/server@0.6.2
  - @clientdb/schema@0.6.2

## 0.6.1

### Patch Changes

- ecd0fe8: `fromPrisma` accepts `models.<Model>.relations.<relation>.mayBeUnreadable: true` at runtime (it threw `unknown option "mayBeUnreadable"`, although the types and the rest of the code supported it). The runtime option lists are now checked against the option types, so they can't drift apart again.
- 0f07e4d: A client no longer revalidates forever when its session loses (or gains) a claim between requests, for example when an email leaves an admin allowlist while a socket's session still has the claim. An answer that isn't stale now removes tokens it lacks whatever the stream position (a claim change has no log entry, so the difference is the session's; tokens it adds still come with the stream), and answers to requests sent before the client's tokens last changed are asked again (`replica.requestGeneration`, which shells pass to `finishLoad` as `askedAt`, replaces `fullRevalidations`). Before, a lazy client holding a claim the answers lacked asked again after every answer while the stream was ahead of them, and `$sync()` never settled.
  
  The `@clientdb/prisma` BigInt and id notices and the server's `DATABASE_URL` notice go to stderr.
- Updated dependencies [f5d8c8f]
- Updated dependencies [c97a3f2]
- Updated dependencies [c6330fa]
- Updated dependencies [7d8c051]
- Updated dependencies [6b078bb]
- Updated dependencies [3e4a59d]
- Updated dependencies [0f07e4d]
- Updated dependencies [be3a012]
- Updated dependencies [8cb87a6]
  - @clientdb/server@0.6.1
  - @clientdb/schema@0.6.1

## 0.6.0

### Minor Changes

- ba09b8f: Force sync and load modes guarded by the server.
  
  **New**
  
  - `entity.forceSync()` and `db.<model>.forceSync(ids)` (up to 100 ids) read rows again from the database for the caller: the requested rows and their `eager: true` children as the viewer reads them now, applied as a revalidation of those rows (requested ids the answer doesn't return are dropped). They resolve once the rows are on the device, with `{ missing }`; a hidden row is reported missing, like a row that doesn't exist. Also `engine.forceSync(session, { model, ids })` and `POST …/force-sync`.
  - `createDatabaseClient({ load: "all" })` downloads every model the session can read at startup (`"lazy"` and the default `"schema"` as before). Swift: `ClientDB.open(…, load: .all)`.
  - `session()` returns `load` (`"lazy"`, `"schema"` by default, or `"all"`): the most its client may download. A `"lazy"` session gets no bootstrap rows and can't read a model whole, whatever its client asks for. And `forceSync: true` allows force sync (off by default). Both travel in sync tokens.
  - Refusals answer 403 `{ code: "NotAllowed", permission }` (WebSocket close code 4403); the client throws `NotAllowedError` (a `SyncRequestError`), stops syncing on `permission: "load"` and `$ready()` rejects. Swift: `SyncError.notAllowed(permission:message:)`.
  - `bootstrapRowWarning` names `load: "all"` bootstraps.
  
  **Breaking**
  
  - The protocol gains `load` in pulls and the WebSocket `hello`, `?load=all` on bootstraps, `POST /force-sync`, and the `NotAllowed` error. With `load: "lazy"`, tokens gained later no longer bring rows: the client loads what it reads again.
  - `QueryError` is now `RequestError` (it also covers malformed force sync requests).
  - `Session` (the engine's resolved session) has `load` and `forceSync`; build sessions with `createSession`.
  - Storage factories receive `(schema, { load })`; IndexedDB refetches models a changed `load` holds differently.
  - `createDatabaseClient({ load: "all", eviction })` throws: every model is held whole.
  - Swift: the per-model `LoadMode` enum (`eager`, `lazy`) is now `ModelLoad`; `LoadMode` is the client's (`lazy`, `schema`, `all`), and `load: .eager` becomes `load: .schema`. `Replica(allLazy:)` is `Replica(load:)`, and `SyncTransport` gains `forceSync(_:)` and `bootstrap(models:load:)`.
- e472362: Fixes for what the Screen Studio admin dashboard ran into.
  
  **New**
  
  - `where` takes `or`: alternatives of which at least one must hold, next to the field conditions that all must. It works in server queries, for example "name or email contains": `db.user.query({ where: { or: [{ name: { contains: text, mode: "insensitive" } }, { email: { contains: text, mode: "insensitive" } }] }, limit: 50 })`. It works the same in local reads. Each condition inside the alternatives must be allowed by the model's `query.fields`. The protocol's `QueryRequest.where` takes `{ or: [[…], […]] }` clauses. Swift: `.or([…], […])`.
  - A named rule (`defineRule(…, { name })`, `$.named`) may reach the viewer in several ways, such as an owner column or a membership. Each way gets its own token kind, `name#1`, `name#2`, …, numbered by the shape of the path. A name that covers one way keeps its name.
  
  **Fixes**
  
  - `where({ id })` on a lazy model loads that row instead of the whole model. Before, it fetched every row the session could read. Swift: `where(\.id == …)`.
  - `clientdb migrate <module>` loads app modules that use the path aliases of their nearest `tsconfig.json`, or extensionless imports. It loads them through tsx, which `@clientdb/server` now depends on.
  - `clientdb migrate --dry-run` works on a database clientdb never ran on, including one whose clientdb tables an app migration created empty.
  - `fromPrisma` refuses implicit many-to-many relations instead of dropping them silently. The error explains both ways out: make the join table an explicit model to sync it, or `omit` either list field to leave the relation out. `omit` takes those list fields, and only those relations.
  
  **Breaking**
  
  - `QueryRequest.where` is a list of `QueryClause`s (a condition, or `{ or }`). Swift: `QueryRequest(clauses:)`, and `QuerySpec.clauses` replaces `conditions`. `Predicate.condition` is now `Predicate.clause`.
- ae21c0d: A new sync engine (wire protocol v3, `docs/sync-architecture.md`). Clients and servers of this version only talk to each other; stored client data from earlier versions is fetched again.
  
  **Setup without migrations.** The engine keeps its bookkeeping in its own Postgres schema, `clientdb`, and installs one capture trigger per synced table when it first starts (`createEngine({ setup: "auto" })`, the default). `npx clientdb setup <module>` does it from a deploy step, and `--print-sql` prints the SQL for a migration of your own (then use `setup: "verify"`, which refuses to serve until it matches). Nothing goes into `schema.prisma` anymore: `npx clientdb-prisma models` and `npx clientdb-prisma triggers` are gone, and so are the `Clientdb*` Prisma models, the `clientdb_*` tables and adopting existing rows. Every write to a synced table syncs (Prisma, raw SQL, other services, cascades); a statement over `bulkRows` rows (default 1,000) or a `TRUNCATE` is logged as one invalidation. `engine.changed()`, `engine.reconcile()`, `engine.resync()`, `engine.uncaptured()`, the `warnUntracked` handler option and `resyncInvalidateThreshold` are removed. A write sends `pg_notify` only when it finds the queue empty.
  
  **Access as tokens and an access plan.** Read rules compile into an access plan that the server sends to clients. Viewers hold tokens (`user|<id>`, `team.member|<teamId>`, `claim:staff|*`); a change is routed by the tokens its old and new values name and decided per recipient from the change itself. Clients evaluate the plan over what they hold, so rows readable through a parent (`$.canRead(row.parent)`) leave with it, and every answer ships the parents its rows need. `db.$groups` is now `db.$tokens`; the `onAccessRemoved` hook receives `tokens`.
  
  **Required relations a viewer may not read.** The engine warns at startup when the rules don't prove a required relation's target readable wherever its row is. `t.belongsTo(…).mayBeUnreadable()` (Prisma: `models.<Model>.relations.<relation>.mayBeUnreadable`) types it nullable on clients; the schema IR exports the flag.
  
  **Revalidation instead of reloads.** `POST …/revalidate` reads what a client holds again with per-item digests (unchanged items answer `same`). Clients revalidate after an invalidation, a gained token, a plan change (a deploy with new rules), or when the server pruned its log past them (the `revalidate` answer); `reset` is only for a server restored from a backup. Every answer carries the position it was read at, and clients apply it once their stream reached it.
  
  **Lazy clients receive only what they hold.** Lazy clients send their interest (rows and collections they hold); the server delivers changes of those only. Pulls name the interest by an order-independent hash and send only what changed (`interestHash`, `interestChange`; `interestUnknown` when the server lacks the set), so an idle pull stays small at any held-row count. Answers read behind the stream ask for a replay of what their rows received since.
  
  **Force sync** reads rows again from the database for the caller and applies them as a revalidation (`{ missing }`).
  
  **Swift**: `ClientDBCore` implements protocol v3 and passes every conformance vector; the client revalidates, sends interest by hash, and stores tokens and the plan (SQLite layout v3: older stored data is dropped and fetched again).

### Patch Changes

- e094901: The documentation now lives at [clientdb.com](https://clientdb.com): package homepages and README links point there.
- Updated dependencies [e094901]
- Updated dependencies [ba09b8f]
- Updated dependencies [67b2262]
- Updated dependencies [e472362]
- Updated dependencies [ae21c0d]
  - @clientdb/schema@0.6.0
  - @clientdb/server@0.6.0

## 0.5.0

### Minor Changes

- 9c12ed4: **0.5.0: the public API settles.** Many breaking changes; the old APIs are removed, not deprecated. Wire protocol v2 and schema IR v2: clients and servers of 0.4 and 0.5 don't talk to each other, and open tabs reload once when you deploy. Also: sessions with claims and read-only access, restricted fields, server queries, lazy clients with eviction, at-most-once writes across long offline periods, retention, a round of security fixes and a faster sequencer. The root `CHANGELOG.md` has the same notes, grouped.
  
  **Breaking**
  
  - Schema: `model(fields, options)` takes no name; `createSchema({ user, todo }, { viewer })` names models by their key. Relations are fields, `t.belongsTo("project", { inverse, foreignKey, onDelete, eager })`, replacing `schema(models, (relations) => …)` and `relations.belongsTo`.
  - `owned` is removed. Delete cascades come from `onDelete` alone: `t.belongsTo("todo", { inverse: "comments", onDelete: "cascade" })` (default `"setNull"` for nullable relations, `"restrict"` otherwise), or the relation's `onDelete` in `schema.prisma` with `fromPrisma` (`Cascade`, `SetNull`, anything else restricts). Client deletes, undo, `ensureUndoable` and archive inheritance follow cascading relations, and a model may cascade from several parents. Schema metadata has `cascadingParents` / `cascadingChildren` instead of `owner` / `ownedChildren`, and the schema IR drops `owned`.
  - Load modes are `"eager"` and `"lazy"`; `"eager:critical"` and `"partial"` are gone (a lazy model loads by its id, unique fields and foreign keys). `db.$ready()` takes no level; `<DatabaseProvider ready>` is a boolean.
  - `fromPrisma`: per-model options move under `models: { Todo: { load, id: { prefix }, restricted, archivable, relations: { project: { eager } } } }`, replacing the top-level `load` and `owned` lists; `eager` is the only relation option. Mistakes are type errors on the offending key, misspelled model names in `models`, `omit` and `notSecret` included.
  - Permissions: rules receive `$` as an argument. `defineModelRules(schema, "todo", { … })`, `defineRule(schema, "project", (project, $) => …, { name })` and `definePermissions(schema, [rules…], { strict, groups })` replace `createRules`, `rules(…)` and `rules.fn`; explicit groups move to `definePermissions`' `groups`.
  - `$.canRead(comment.todo)` (and `$.canRead(comment.todo, { except })`), in read and write rules, replaces `comment.todo.canRead()`. Nothing is readable implicitly: children no longer inherit their parent's read rule, so give each synced model a `read` rule; `read: (comment, $) => { return $.canRead(comment.todo); }` reads like the parent and is re-tagged in bulk when the parent's access changes. Outside production (`strict`), `definePermissions` fails on a synced model without a read rule.
  - `update` rules are field groups: `{ when, fields }` or a list of them. Each changed field must belong to a group whose `when` holds before and after.
  - Sessions: the handlers' `viewer(request)` option is now `session(request)`, returning `{ viewer, claims?, readOnly?, tenant? }` or `null`; `verifyJwt({ viewer })` is now `verifyJwt({ session })`. Sync tokens carry the whole session. On the client, `db.$viewerId` is `db.$viewerId`. Engine methods take a `Session` (`createSession(viewer, { claims, readOnly, tenant })`) instead of tenant and viewer ids (`bootstrap`, `pull`, `push`, `partial`, `connect`), and `engine.viewerGroups` is `engine.sessionGroups(session)`. Sync ids are opaque strings.
  - Server mutators, `createEngine({ mutators })`, `db.$call` and the `call` operation are removed: server logic stays in your own server actions or routes, wrapped in `db.$action(fn)`.
  - `EntitiesOf<Schema>` (`DB["Todo"]`) replaces the public `EntityOf`.
  - `db.$sync()` resolves only after a pull that started after the call (a barrier on live sockets).
  - Security defaults that refuse what 0.4 accepted: sync token secrets and `verifyJwt({ secret })` need at least 32 characters; POST bodies must be `application/json` (others get 415); `?token=` is read only on WebSocket upgrades; without `cors`, a cross-origin WebSocket needs a sync token (cookies alone get 403).
  - Custom `Reactivity` implementations need a `reaction(onInvalidate)` method (`signals` and `mobxReactivity()` have it).
  - Engine: `sequenceOnce()` is removed; `sequenceNow()` takes no arguments and `drainChanges()` resolves once the backlog is empty, both returning nothing.
  - Prisma apps: re-run `npx clientdb-prisma models` and migrate (new `clientdb_row.field_readers`, `clientdb_log.created_at` and `nonce`, `clientdb_head.transactions_horizon` and `clientdb_transactions.head` columns), and regenerate the capture triggers with `npx clientdb-prisma triggers src/sync/schema.ts` (they now cover `serverOnly` models, key changes, TRUNCATE and cascaded rows, and wake the sequencer). Engine-owned tables get the new columns from `clientdb migrate`.
  
  **Migrating**
  
  1. Rewrite models as `model(fields, options)` with `t.belongsTo` relations, and build the schema with `createSchema({ … }, { viewer })`. With Prisma, move `load` under `fromPrisma`'s `models` and drop `owned`: give the relation `onDelete: Cascade` in `schema.prisma` (`onDelete: "cascade"` in a TypeScript schema).
  2. Replace `"eager:critical"` with `"eager"` and `"partial"` with `"lazy"`; `ready="critical"` becomes `ready`.
  3. Rewrite rules with `defineModelRules` / `defineRule` / `definePermissions(schema, …)`, taking `$` as an argument. Replace `row.rel.canRead()` with `$.canRead(row.rel)`, add `read: (child, $) => { return $.canRead(child.parent); }` to each formerly owned child, and turn `update.fields` into `{ when, fields }` groups.
  4. Rename the handlers' `viewer:` to `session:` and return `{ viewer: id }`; use `db.$viewerId`.
  5. Move mutators into server actions called through `db.$action`.
  6. Replace `EntityOf<Schema, "todo">` with `EntitiesOf<Schema>["Todo"]`.
  7. Use a sync token secret of at least 32 characters (`openssl rand -base64 32`), and pass `cors` if pages on other origins call the server.
  8. Prisma: re-run `npx clientdb-prisma models` and `npx clientdb-prisma triggers <schema module>`, and migrate. Then, on every app, run `npx clientdb migrate <engine module>` when deploying (`--dry-run` shows the plan first).
  
  **New**
  
  - Restricted fields: `.restricted()` (or `models.X.restricted`) with per-field read rules, `read: { when, fields: { inviteCode: (project) => isAdmin(project) } }`; hidden fields are `undefined` on the client.
  - Claims: `declareClaim("staff")`, granted by the session callback, used as conditions in rules, and `db.$session.hasClaim($staff)` on the client. Read-only sessions and routes (`readOnly: true`, `ReadOnly` rejections, `ReadOnlyError`), and `createDatabaseClient({ readOnly: true })`.
  - Live sockets check their session again every token lifetime and renew sync tokens; changed claims move rows on and off the device.
  - Writes apply at most once, also across long offline periods: applied transaction ids are kept for `retention.transactions` (default the longer of `retention.log` and 90 days), a pull from a client behind the pruned log is answered with `reset` before anything it sent is applied, and a resend the server may have applied after its id was pruned is refused with the new `Stale` code instead of applied twice. The client stamps each transaction with the sync position it is first sent from.
  - Server queries: `db.todo.query({ where, orderBy, limit })` with `POST /query`, keyset pages and per-model `query: { fields, maxLimit }` rules; text operators (`contains`, `startsWith`, `endsWith`) in `where`.
  - Eager relations (`eager: true`) load children with their parent; `createDatabaseClient({ load: "lazy" })`; `eviction: { maxRows }` drops the loads used longest ago that nothing observes.
  - Fields: `t.uuid({ prefix })`, `t.decimal()`, `.unique()`, `.generated()` (Prisma autoincrement and `dbgenerated()` columns).
  - `db.$action(fn, { optimistic })` previews a server action's outcome on the device.
  - Engine: `retention: { log, transactions, archived }` with `engine.prune()` (clients behind the pruned log start over), `hooks: { onWriteRejected, onAccessRemoved }`, `bootstrapRowWarning`, `cascadeRowLimit` and `recentLogActions`. `clientdb migrate --dry-run` and `engine.migrationPlan()`; `clientdb migrate` prunes after migrating.
  - Prisma: `models.X.archivable` with `archivedAt`/`archivedBy` columns, so Prisma tables support `archive()`, `unarchive()` and `retention.archived`.
  - Transient database failures (lost connection, shutdown, statement timeout, deadlock) throw `Unavailable`: HTTP answers 503, a live socket closes with 1011, and the client keeps the transaction and resends it.
  
  **Fixes**
  
  - Security: cross-site WebSockets authenticated by cookies are refused, and an opaque `null` Origin no longer crashes the server; non-JSON POST bodies (forms, no-cors fetches) get 415, closing a CSRF path to push; tokens in URLs are read only on WebSocket upgrades, and the Swift client sends its token as a header; secrets under 32 characters are refused; malformed JWTs and JWKS keys that don't fit the token's algorithm answer 401 instead of 500; written values are checked against their field (type, enum, nullability) before rules run; client archives and creates of archived rows are stamped with the server's clock and viewer and need the archive rule, so a back-dated archive can't make retention delete a row; writes to rows the viewer can't read get the same `NotFound` as missing rows; an unreadable restricted field is refused in no-op updates too; Postgres messages stay out of rejections; model and field names such as `__proto__` are unknown names; rows are routed no wider than their read rules (`$.public` next to other conditions, claim or viewer conditions through related rows; a negated membership inside another membership is refused).
  - Sync: a restored database is detected through per-entry nonces in sync positions, and clients past the backup start over (servers drop their in-memory recent log too); a process that would miss pruned log entries drops the affected connections; a failed delivery drops the live connection instead of skipping the batch; a process still on an access plan another process migrated away from answers `Unavailable` instead of routing with old rules; non-default tenants are refused on external tables; updates are recorded with the row as the database stored it; a Postgres-terminated connection no longer crashes the process; a bootstrap or pull stream the consumer stops reading is rolled back; concurrent capture drains no longer deadlock, and the background loop survives a failed pass; `FsSnapshotStore` names files by a hash of the key.
  - Client: tabs and IndexedDB stay consistent across fresh loads, sign-out (`$clear()` stops every tab), stale models and storage upgrades (unsent writes survive); moved rows stay out, load answers drop rows they no longer hold, and a reset replaces local state; observed lazy reads and server queries load again after access changes; eviction keeps every load holding an observed row and settles only unsent transactions as `AccessLost`; upserts kept aside for a load are dropped when the viewer loses their groups; undo compares with the row without previews; `useLive` and `live()` keep data observed across re-renders.
  - Prisma: capture triggers record key changes, TRUNCATE and rows that cascades or app triggers change during engine writes (`captureDrift` reports older triggers as missing); captured writes to `serverOnly` models re-route rows; fields required by Prisma's tables are checked only when writing to them.
  
  **Performance**
  
  - Captured writes are drained in batches in the same step that sequences the outbox, and Postgres notifications wake the sequencer and followers instead of the 250 ms poll (kept as a fallback). Concurrent `sequenceNow` calls share one run, and a process publishes its own batches from memory.
  - Each log batch is delivered only to the connections it can reach, with one serialized packet per group set.
  - Polls and reconnects catch up from an in-memory log of recent actions (`recentLogActions`, default 50,000), indexed by group so a catch-up visits only its viewer's rows.
  - Routing prefetches each step's rows per page, side-table rows are looked up by key (adopting millions of Prisma rows is no longer quadratic), and routing metadata is written by key.

### Patch Changes

- Updated dependencies [9c12ed4]
  - @clientdb/schema@0.5.0
  - @clientdb/server@0.5.0

## 0.4.0

### Minor Changes

- 4c426b1: Owned children now inherit their parent's read access, as documented: an `owned: true` child without a read rule is readable exactly when its parent is (`parent.canRead()`), and strict mode no longer asks for a rule for it. Its writes still need rules; an explicit `read` rule still wins.
  
  `owned: { inheritAccess: false }` is removed (it only switched off a set-based re-tagging optimization; give the child its own read rule instead), and so is `inheritAccess` on relation metadata and in the schema IR. The engine's `bulkInherit` option is now internal.
- 5f319ba: `owned` no longer silently overrides `onDelete`. `belongsTo(…, { owned: true, onDelete })` is a type error and throws (owned relations always cascade), and `fromPrisma`'s `owned` refuses a relation whose schema.prisma `onDelete` isn't `Cascade`, so deleting a parent with Prisma Client and with clientdb does the same thing.
- a5c02b9: `load: { partial: [...] }` is now `load: "partial"`, and every relation's foreign key is a load key. Before, a reference left out of the list was treated as fully loaded, so `user.comments` reported `"complete"` while showing only the comments already on the device; now each parent's collection loads (and reports `"partial"`) on its own.
  
  Migrating: replace `load: { partial: ["todoId"] }` with `load: "partial"` (in `model()` options or `fromPrisma`'s `load`). The old shape throws with a pointer to the new one, and a partial model without a relation to a parent is rejected (use `"lazy"`). On your own tables (Prisma), index every foreign key of a partial model, such as `@@index([authorId])`.
  
  `engine.partial` / `partialMany` only load a partial model by one of its load keys (or as a whole, for reloads after `invalidate`); loads by other fields return nothing.
  
  Model and schema hashes now cover `load` and each relation's `onDelete`, so a client running an older bundle gets `SchemaOutdated` after a load-strategy change instead of showing a now-partial model as complete. Every schema hash changes once with this release, so open tabs reload when you deploy it. Migrations compare the new `shapeHash` (the previous formula), so stored snapshots stay valid and changing only `load` or `onDelete` needs no migration.
- 5ea54c1: The schema names its viewer model: `schema(models, relations, { viewer: "member" })` or `fromPrisma(models, { viewer: "Member" })`, defaulting to the `user` model. `db.$viewer` is now typed as that model's entity (it was a union of every model, so `db.$viewer?.name` didn't type-check), and `createRules(schema)` takes the viewer from the schema; an explicit `createRules(schema, { viewer })` must match it. New exports: `ViewerModel`, `SchemaOptions`; `Schema` has a third type parameter and a `viewer` property.
- 5bb3959: One way to keep a model on the server: `model("auditLog", { … }, { serverOnly: true })`, or `fromPrisma(models, { serverOnly: ["AuditLog"] })`. A server-only model needs no rules, clients can't write it, and it and its relations are left out of client types, accessors and generated Swift code; rules can still read it.
  
  Removed, with errors that name the replacement:
  
  - `load: "local"`. It was documented as "never synced", but the server accepted and fanned out its writes, required rules for it, and its collections reported `complete` without loading the server's rows.
  - `sync: false` on models (now `serverOnly: true`).
  - `rules("model", "server-only")` (mark the model `serverOnly` in the schema; rules for a server-only model now throw).
  
  The schema IR writes `serverOnly` instead of `sync`; the Swift client still reads `"sync": false`.
- cd181ea: `sync` no longer means three things. `fromPrisma`'s `sync` (the secret-looking columns that may go to clients) is now `notSecret`, and `createDatabaseClient({ sync: false })` (no network) is now `network: false`; the model option became `serverOnly` earlier. The old spellings throw with the new name.
- bc76ce5: `updatedAt` fields now change on every update, as documented. Declare them with the field modifier `updatedAt: t.timestamp().updatedAt()` (the `updatedAt` model option is removed and throws; `fromPrisma` maps `@updatedAt` to it). The client stamps the field at once on every update that changes another field (optimistically, and the operation carries the value), the server stamps it on updates made on the server (system writes, mutators) on engine-owned tables too, and field permissions (`update.fields`) never need to list it. Previously the field was only set on insert, except on Prisma tables, where clients didn't receive the new value until a reconcile. `dirtyFields` doesn't list stamped fields. New: `completeUpdate` in `@clientdb/core` (`spec/replica.md` §4.1), mirrored by the Swift client.

### Patch Changes

- 769986f: `fromPrisma` rough edges:
  
  - Creating a row of a model whose omitted column is required without a database default is refused with a `Validation` error naming the column, instead of failing in Postgres with a 500 (`ExternalModelStorage.requiredOmitted`).
  - On the server in development, `fromPrisma` notes once which columns change shape on clients: `BigInt` columns (numbers, exact up to 2^53) and `cuid()`/`ulid()`/`nanoid()` defaults (UUIDv7 from clients).
  - `clientdb-prisma triggers` finds `triggers.sql` when the generator block relies on the default output.
- Updated dependencies [12baaa7]
- Updated dependencies [e2e5f94]
- Updated dependencies [bf88561]
- Updated dependencies [9e7283b]
- Updated dependencies [2b335ec]
- Updated dependencies [ae2dfe1]
- Updated dependencies [4c426b1]
- Updated dependencies [5f319ba]
- Updated dependencies [a5c02b9]
- Updated dependencies [769986f]
- Updated dependencies [aa6a68a]
- Updated dependencies [ff18751]
- Updated dependencies [5ea54c1]
- Updated dependencies [5bb3959]
- Updated dependencies [d6405c3]
- Updated dependencies [4fc0e65]
- Updated dependencies [bc76ce5]
  - @clientdb/server@0.4.0
  - @clientdb/schema@0.4.0
