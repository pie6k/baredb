---
"@clientdb/schema": minor
"@clientdb/core": minor
"@clientdb/client": minor
"@clientdb/react": minor
"@clientdb/mobx": minor
"@clientdb/server": minor
"@clientdb/prisma": minor
---

**0.5.0: the public API settles.** Many breaking changes; the old APIs are removed, not deprecated. Wire protocol v2 and schema IR v2: clients and servers of 0.4 and 0.5 don't talk to each other, and open tabs reload once when you deploy.

**Breaking**

- Schema: `model(fields, options)` takes no name; `createSchema({ user, todo }, { viewer })` names models by their key. Relations are fields, `t.belongsTo("project", { inverse, foreignKey, onDelete, eager })`, replacing `schema(models, (relations) => …)` and `relations.belongsTo`.
- `owned` is removed. Delete cascades come from `onDelete` alone: `t.belongsTo("todo", { inverse: "comments", onDelete: "cascade" })` (default `"setNull"` for nullable relations, `"restrict"` otherwise), or the relation's `onDelete` in `schema.prisma` with `fromPrisma` (`Cascade`, `SetNull`, anything else restricts). Client deletes, undo, `ensureUndoable` and archive inheritance follow cascading relations, and a model may cascade from several parents.
- Load modes are `"eager"` and `"lazy"`; `"eager:critical"` and `"partial"` are gone (a lazy model loads by its id, unique fields and foreign keys). `db.$ready()` takes no level; `<DatabaseProvider ready>` is a boolean.
- `fromPrisma`: per-model options move under `models: { Todo: { load, id: { prefix }, restricted, archivable, relations: { project: { eager } } } }`, replacing the top-level `load` and `owned` lists; `eager` is the only relation option. Mistakes are type errors on the offending key, misspelled model names in `models`, `omit` and `notSecret` included; `FromPrismaOptions<typeof prismaModels>` only takes Prisma model names under `models`.
- Permissions: rules receive `$` as an argument. `defineModelRules(schema, "todo", { … })`, `defineRule(schema, "project", (project, $) => …, { name })` and `definePermissions(schema, [rules…], { strict, groups })` replace `createRules`, `rules(…)` and `rules.fn`; explicit groups move to `definePermissions`' `groups`.
- `$.canRead(comment.todo)` (and `$.canRead(comment.todo, { except })`), in read and write rules, replaces `comment.todo.canRead()`. Nothing is readable implicitly: children of owned relations no longer inherit their parent's read rule, so give each synced model a `read` rule, `read: (comment, $) => { return $.canRead(comment.todo); }` to read like the parent (re-tagged in bulk when the parent's access changes). Outside production, `definePermissions` fails on a model without a read rule.
- `update` rules are field groups: `{ when, fields }` or a list of them. Each changed field must belong to a group whose `when` holds before and after.
- Sessions: the handlers' `viewer(request)` option is now `session(request)`, returning `{ viewer, claims?, readOnly?, tenant? }` or `null`; `verifyJwt({ viewer })` is now `verifyJwt({ session })`. Sync tokens carry the whole session. On the client, `db.$viewerId` is `db.$session.viewerId`.
- Server mutators, `createEngine({ mutators })`, `db.$call` and the `call` operation are removed: server logic stays in your own server actions or routes, wrapped in `db.$action(fn)`.
- `EntitiesOf<Schema>` (`DB["Todo"]`) replaces the public `EntityOf`.
- `db.$sync()` resolves only after a pull that started after the call (a barrier on live sockets).
- Prisma apps: re-run `npx clientdb-prisma models` and migrate (new `clientdb_row.field_readers`, `clientdb_log.created_at`, `clientdb_head.transactions_horizon` and `clientdb_transactions.head` columns), and regenerate the triggers with `npx clientdb-prisma triggers src/sync/schema.ts`, which now covers `serverOnly` models too.

**New**

- Restricted fields: `.restricted()` (or `models.X.restricted`) with per-field read rules, `read: { when, fields: { inviteCode: (project) => isAdmin(project) } }`; hidden fields are `undefined` on the client.
- Claims: `declareClaim("staff")`, granted by the session callback, used as conditions in rules, and `db.$session.hasClaim($staff)` on the client. Read-only sessions and routes (`readOnly: true`, `ReadOnly` rejections, `ReadOnlyError`), and `createDatabaseClient({ readOnly: true })`.
- Live sockets check their session again every token lifetime and renew sync tokens; changed claims move rows on and off the device.
- Writes apply at most once, also across long offline periods: applied transaction ids are kept for `retention.transactions` (default the longer of `retention.log` and 90 days), a pull from a client behind the pruned log is answered with `reset` before anything it sent is applied, and a resend the server may have applied after its id was pruned is rejected with the new `Stale` code instead of applied twice.
- Server queries: `db.todo.query({ where, orderBy, limit })` with `POST /query`, keyset pages and per-model `query: { fields, maxLimit }` rules; text operators (`contains`, `startsWith`, `endsWith`) in `where`.
- Eager relations (`eager: true`) load children with their parent; `createDatabaseClient({ load: "lazy" })`; `eviction: { maxRows }`.
- Fields: `t.uuid({ prefix })`, `t.decimal()`, `.unique()`, `.generated()` (Prisma autoincrement and `dbgenerated()` columns).
- `db.$action(fn, { optimistic })` previews a server action's outcome on the device.
- Engine: `retention: { log, archived }` with `engine.prune()` (clients behind the pruned log start over), `hooks: { onWriteRejected, onAccessRemoved }`, `bootstrapRowWarning` and `cascadeRowLimit`. `clientdb migrate --dry-run` and `engine.migrationPlan()`; `clientdb migrate` prunes after migrating.
- Prisma: `models.X.archivable` with `archivedAt`/`archivedBy` columns, so Prisma tables support `archive()`, `unarchive()` and `retention.archived`.

**Migrating**

1. Rewrite models as `model(fields, options)` with `t.belongsTo` relations, and build the schema with `createSchema({ … }, { viewer })`; with Prisma, move `load` under `fromPrisma`'s `models` and drop `owned`: give the relation `onDelete: Cascade` in `schema.prisma` (`onDelete: "cascade"` in a TypeScript schema).
2. Replace `"eager:critical"` with `"eager"` and `"partial"` with `"lazy"`.
3. Rewrite rules with `defineModelRules` / `defineRule` / `definePermissions(schema, …)`, taking `$` as an argument. Replace `row.rel.canRead()` with `$.canRead(row.rel)`, and add `read: (child, $) => { return $.canRead(child.parent); }` to each formerly owned child.
4. Rename the handlers' `viewer:` to `session:` and return `{ viewer: id }`; use `db.$session.viewerId`.
5. Move mutators into server actions called through `db.$action`.
6. Replace `EntityOf<Schema, "todo">` with `EntitiesOf<Schema>["Todo"]`.
7. Prisma: re-run `npx clientdb-prisma models` and `npx clientdb-prisma triggers <schema module>`, migrate, then `npx clientdb migrate <engine module>`.
