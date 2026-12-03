# @clientdb/server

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
  - Sessions: the handlers' `viewer(request)` option is now `session(request)`, returning `{ viewer, claims?, readOnly?, tenant? }` or `null`; `verifyJwt({ viewer })` is now `verifyJwt({ session })`. Sync tokens carry the whole session. On the client, `db.$viewerId` is `db.$session.viewerId`. Engine methods take a `Session` (`createSession(viewer, { claims, readOnly, tenant })`) instead of tenant and viewer ids (`bootstrap`, `pull`, `push`, `partial`, `connect`), and `engine.viewerGroups` is `engine.sessionGroups(session)`. Sync ids are opaque strings.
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
  4. Rename the handlers' `viewer:` to `session:` and return `{ viewer: id }`; use `db.$session.viewerId`.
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
  - @clientdb/core@0.5.0
  - @clientdb/client@0.5.0

## 0.4.0

### Minor Changes

- 9e7283b: `createEngine({ permissions })` takes its schema from the permissions (`createRules(schema)` already names it), so `schema` is optional. When it's passed and isn't the permissions' schema, `createEngine` throws instead of compiling access for one schema and storing rows for another. `EngineOptions.permissions` is now typed `Permissions<S>`. Docs drop the redundant `schema` and, where `DATABASE_URL` is the default anyway, `database`.
- 2b335ec: Plain Node.js servers: `createSyncServer` now plugs into Express and Connect (`syncServer.middleware`), Fastify (`app.register(syncServer.fastify)`) and Hono or Bun (`syncServer.fetch`), and `syncServer.attachWebSocket(server)` adds the realtime socket to a server you created. New `cors` and `bodyLimit` options (default 16 MiB) on `createSyncServer`, `createFetchHandler` and the Next.js handler. `syncServer.close()` now returns a promise: it closes sockets with code 1001, refuses new ones and stops the sequencer it started. A throwing `viewer` now answers 500 instead of hanging the request (and crashing the process with an unhandled rejection), `attach` leaves other listeners' WebSocket upgrades alone, and malformed JSON bodies answer 400. The `viewer` callback of `createSyncServer` also gets the Node request as `raw`.
- ae2dfe1: One name for each thing: the permission helpers `$.all` and `$.any` are removed in favour of `$.and` and `$.or` (they were documented as "same as"), and `Collection.findById(id)` (which returned `null`) is now `get(id)` returning `undefined`, the same name and convention as `db.issue.get(id)`.
- 4c426b1: Owned children now inherit their parent's read access, as documented: an `owned: true` child without a read rule is readable exactly when its parent is (`parent.canRead()`), and strict mode no longer asks for a rule for it. Its writes still need rules; an explicit `read` rule still wins.
  
  `owned: { inheritAccess: false }` is removed (it only switched off a set-based re-tagging optimization; give the child its own read rule instead), and so is `inheritAccess` on relation metadata and in the schema IR. The engine's `bulkInherit` option is now internal.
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
- d6405c3: `createSyncServer` serves under `/api/sync` by default, the client's default `url`, instead of `/sync`, so an unconfigured server and client meet. Pass `basePath: "/sync"` to keep the old path. It also accepts `warnUntracked`, like the fetch and Next.js handlers.
- 4fc0e65: Safer token and error defaults:
  
  - Sync tokens carry `aud: "clientdb-sync"`, and the handlers accept a bearer token as a sync token only with that audience, so another HS256 token signed with the same secret (another app's, or staging's) isn't one. New exports: `verifySyncToken`, `SYNC_TOKEN_AUDIENCE`.
  - `verifyJwt` and `verifyJwtToken` refuse tokens without an expiry (`exp`), which would otherwise never expire.
  - `verifyJwt({ jwks })` warns in development when no `audience` is set: without one, tokens your auth provider issued for your other apps are accepted.
  - In production, a failed request answers `{ error: "internal error" }` instead of the error message (database errors name tables and constraints); the details are still logged.
- bc76ce5: `updatedAt` fields now change on every update, as documented. Declare them with the field modifier `updatedAt: t.timestamp().updatedAt()` (the `updatedAt` model option is removed and throws; `fromPrisma` maps `@updatedAt` to it). The client stamps the field at once on every update that changes another field (optimistically, and the operation carries the value), the server stamps it on updates made on the server (system writes, mutators) on engine-owned tables too, and field permissions (`update.fields`) never need to list it. Previously the field was only set on insert, except on Prisma tables, where clients didn't receive the new value until a reconcile. `dirtyFields` doesn't list stamped fields. New: `completeUpdate` in `@clientdb/core` (`spec/replica.md` §4.1), mirrored by the Swift client.

### Patch Changes

- 12baaa7: In development, the sync handlers warn once when `anonymous` and the rules disagree: read rules use `$.public` but signed-out requests get 401, or `anonymous: true` is set but no rule uses `$.public`.
- bf88561: In development, `createEngine` now replaces its cached engine when any rule changes (write rules, `update.fields`, `enforce`, `validate`, explicit groups), when mutators, migrations or engine settings change, not only when read rules do. `Permissions` exposes the `fingerprint` it uses.
- 769986f: `fromPrisma` rough edges:
  
  - Creating a row of a model whose omitted column is required without a database default is refused with a `Validation` error naming the column, instead of failing in Postgres with a 500 (`ExternalModelStorage.requiredOmitted`).
  - On the server in development, `fromPrisma` notes once which columns change shape on clients: `BigInt` columns (numbers, exact up to 2^53) and `cuid()`/`ulid()`/`nanoid()` defaults (UUIDv7 from clients).
  - `clientdb-prisma triggers` finds `triggers.sql` when the generator block relies on the default output.
- Updated dependencies [e2e5f94]
- Updated dependencies [1bd77f8]
- Updated dependencies [ae2dfe1]
- Updated dependencies [4c426b1]
- Updated dependencies [5f319ba]
- Updated dependencies [a5c02b9]
- Updated dependencies [769986f]
- Updated dependencies [7725846]
- Updated dependencies [aa6a68a]
- Updated dependencies [ff18751]
- Updated dependencies [5ea54c1]
- Updated dependencies [5bb3959]
- Updated dependencies [cd181ea]
- Updated dependencies [bc76ce5]
  - @clientdb/schema@0.4.0
  - @clientdb/client@0.4.0
  - @clientdb/core@0.4.0
