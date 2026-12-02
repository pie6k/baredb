# @clientdb/client

## 0.5.0

### Patch Changes

- @clientdb/core@0.5.0
  - @clientdb/schema@0.5.0

## 0.4.0

### Minor Changes

- 1bd77f8: `db.$computed(fn)` and `db.$effect(fn)` derive values and run effects with whichever reactivity the client uses (built-in signals or MobX), so there is no `computed` to pick from the right package. `mobxReactivity()` no longer needs the `mobx` module passed in: it uses the app's `mobx` (a peer dependency); passing one still works.
- ae2dfe1: One name for each thing: the permission helpers `$.all` and `$.any` are removed in favour of `$.and` and `$.or` (they were documented as "same as"), and `Collection.findById(id)` (which returned `null`) is now `get(id)` returning `undefined`, the same name and convention as `db.issue.get(id)`.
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

- 7725846: `createDatabaseClient` (and `createTestClient`) report a type error when the classes in `Register["models"]` and in the `models` option differ. Relations return `Register`'s classes while `db.<model>` returns the option's, so a class listed in only one of them used to type-check and then fail at runtime (a relation typed as `Todo` returning a plain entity without `todo.toggle()`). New export: `RegisterCheck`.
- Updated dependencies [e2e5f94]
- Updated dependencies [4c426b1]
- Updated dependencies [5f319ba]
- Updated dependencies [a5c02b9]
- Updated dependencies [769986f]
- Updated dependencies [aa6a68a]
- Updated dependencies [ff18751]
- Updated dependencies [5ea54c1]
- Updated dependencies [5bb3959]
- Updated dependencies [bc76ce5]
  - @clientdb/schema@0.4.0
  - @clientdb/core@0.4.0
