---
"@clientdb/schema": minor
"@clientdb/core": minor
"@clientdb/client": minor
"@clientdb/react": minor
"@clientdb/mobx": minor
"@clientdb/server": minor
"@clientdb/prisma": minor
---

Force sync and load modes guarded by the server.

**New**

- `entity.forceSync()` and `db.<model>.forceSync(ids)` (up to 100 ids) ask the server to repair rows a backend changed without clientdb noticing. The server re-reads the rows and their `eager: true` children from Postgres (in the table and among the rows it last synced, so inserts and deletes behind its back are found), records every difference as an ordinary change, and routes every checked row and the memberships it defines again; every device that can see them receives the fix. They resolve once the repaired rows are on the device, with `{ repaired, missing }`; a hidden row is reported missing, like a row that doesn't exist. Also `engine.forceSync(session, { model, ids })` and `POST …/force-sync`.
- `createDatabaseClient({ load: "all" })` downloads every model the session can read at startup (`"lazy"` and the default `"schema"` as before). Swift: `ClientDB.open(…, load: .all)`.
- `session()` returns `load` (`"lazy"`, `"schema"` by default, or `"all"`): the most its client may download. A `"lazy"` session gets no bootstrap rows and can't read a model whole, whatever its client asks for. And `forceSync: true` allows force sync (off by default). Both travel in sync tokens.
- Refusals answer 403 `{ code: "NotAllowed", permission }` (WebSocket close code 4403); the client throws `NotAllowedError` (a `SyncRequestError`), stops syncing on `permission: "load"` and `$ready()` rejects. Swift: `SyncError.notAllowed(permission:message:)`.
- `bootstrapRowWarning` names `load: "all"` bootstraps.

**Breaking**

- The protocol gains `load` in pulls and the WebSocket `hello`, `?load=all` on bootstraps, `POST /force-sync`, and the `NotAllowed` error. With `load: "lazy"`, groups granted later no longer bring rows: the client loads what it reads again.
- `QueryError` is now `RequestError` (it also covers malformed force sync requests).
- `Session` (the engine's resolved session) has `load` and `forceSync`; build sessions with `createSession`.
- Storage factories receive `(schema, { load })`; IndexedDB refetches models a changed `load` holds differently.
- `createDatabaseClient({ load: "all", eviction })` throws: every model is held whole.
- Swift: the per-model `LoadMode` enum (`eager`, `lazy`) is now `ModelLoad`; `LoadMode` is the client's (`lazy`, `schema`, `all`), and `load: .eager` becomes `load: .schema`. `Replica(allLazy:)` is `Replica(load:)`, and `SyncTransport` gains `forceSync(_:)` and `bootstrap(models:load:)`.
