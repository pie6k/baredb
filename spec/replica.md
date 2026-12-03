# Replica semantics (spec v2)

The replica is the client-side state machine every clientdb client implements (`@clientdb/core` in TypeScript is the reference; the Swift `ClientDBCore` mirrors it). It is pure: no IO, clocks, randomness or reactivity. Shells feed it local transactions and server packets, and apply the change sets it returns.

Conformance means passing every vector in `spec/vectors/` (§8).

## 1. Schema

The replica is built from the schema IR (`clientdb.schema.json`, `spec/schema-ir.schema.json`):

- **Rows** are arrays in model field order; `id` is always field 0.
- **Cascading children** of a model are the relations with `onDelete: "cascade"` whose `parent` is that model; a model's **cascading parents** are its own relations with `onDelete: "cascade"`. A model may have several.
- **Indexes:** a model is indexed on every foreign key, every unique field and every declared index's first field. Buckets hold every *known* row (visible or not), keyed by its current `data` (§2).
- **Coverage:** an `eager` model is always covered. For a `lazy` model, a read of `(field = key)` needs the coverage `(model, field, key)` when `field` is one of the model's `loadKeys` (`id`, the unique fields, then the `fk` of every relation whose `child` is the model), and the whole-model coverage `(model, null)` otherwise. The whole-model coverage covers every read of the model. A replica created with `load: "lazy"` (a client that bootstraps no rows) treats every model as lazy, and one created with `load: "all"` (a client that bootstraps every model) treats every model as eager.

## 2. Row state

Each known row has:

| Field | Meaning |
|---|---|
| `base` | last server-confirmed row, or null when the server copy is unknown or gone |
| `revision` | revision of `base` (0 when none) |
| `groups` | routing groups the server reported for the row, or null |
| `fieldGroups` | restricted fields the viewer reads, each with its groups (rows of models with restricted fields), or null |
| `transactions` | pending local transactions that touch the row, in commit order |
| `draft` | unsaved field values (field index → value), or none |
| `data`, `visible` | the visible state, derived (§3) |
| `archived` | effectively archived, derived (§5) |

A row is *known* while it has a `base`, a pending transaction or a draft. Otherwise it is forgotten: removed from its table and its index buckets.

The replica also holds the viewer's `groups`, the last applied `syncId`, tombstones (`model:id` → revision), moved marks (`model:id` → revision), a server clock (counts `receive`, `ingest`, `load` and answered loads; each row records the clock when the server last sent it), coverage keys (§7), the pending transactions in commit order, and the undo and redo stacks (§6).

## 3. Visible state

```
replay(row, withDraft):
  exists = base != null;  data = copy(base ?? data)
  for tx in row.transactions, for effect of tx on row (in order):
    create(d) → exists = true; data = copy(d)
    delete    → exists = false
    set(f→v)  → if exists: data[f] = v
  if withDraft and draft and exists: apply draft
  return (exists, data)

recompute(row):
  if no transactions and no draft: base == null ? forget(row) : (data, visible) = (base, true)
  else (visible, data) = replay(row, true); if !visible: discard draft
```

Every change to `data` or `visible` goes through one transition, which updates the index buckets, the visible count and `archived`.

## 4. Local transactions and `expand`

A transaction is `{ id, clientId, operations }` (the creating client; transactions restored from storage keep the id of the session that made them, because the server deduplicates by `(clientId, id)`). The operations are protocol operations (`spec/protocol.md`). `begin(id)` opens one, `apply(operation)` adds an operation, `seal()` closes it, and `abort()` discards it. `commit(id, operations)` is begin, apply each operation, then seal; any error aborts. Exactly one transaction is open at a time.

`apply(operation)` **expands** the operation into row effects, applies them to the open transaction, and records undo steps. Errors carry a code: `Validation`, `Conflict`, `NotFound` or `Restrict`.

- **create(model, id, data):** `data` must hold every field (shells complete inserts first, §4.1), otherwise `Validation`. If a visible row with this id exists → `Conflict`. Effect: `create(row)`. Undo step: delete the row.
- **restore(rows):** each row gets effect `create(row)`. Undo step per row: delete it.
- **update(model, id, data):** the row must be visible, otherwise `NotFound`. Unknown fields, `id`, fields listed in `idFrom`, or generated fields → `Validation`. Effect: `set(fields)`. Undo step: `update(before, after)`, where `before` is the replay without draft.
- **archive / unarchive:** the row must be visible and the model archivable (`Validation` otherwise). Effect: set `archivedAt`/`archivedBy` (null for unarchive). The server stamps a client's archive, and a client's create or restore of an archived row, with its own clock and the session's viewer, so the replica's values are replaced when the row comes back. Undo step:
  - if the row was archived before: `archive(previous archivedAt, archivedBy)`;
  - else, for archive: `unarchive`;
  - else (unarchiving a row that wasn't archived): none.
- **delete(model, id):** the row must be visible. Visit it, then, for every relation pointing at the visited row's model, each *visible* referencing row in the bucket of that foreign key:
  - `cascade` → visit it (recursively);
  - `setNull` → effect `set(fk = null)` on it;
  - `restrict` → error `Restrict`.

  For each visited row, a cascading child model that is not covered on that foreign key for the row's id counts as one *unloaded descendant*. Effects: `delete` on every visited row (dropping its draft), then the `setNull` effects.

  Undo steps, only when there are no unloaded descendants: one silent `update(fk: parent id, expect fk: null)` per nulled row, then `restore(all visited rows as they were, with generated fields null)`: the database fills those in again. Otherwise the transaction is marked not undoable.

`seal()` first turns the drafts of rows touched by the transaction into one `update` operation per row, holding only fields that differ from the replay without draft. If the transaction then has no operations, it disappears. Otherwise it joins the outbox in commit order and its undo entry is recorded (§6).

### 4.1 Completing inserts (shell responsibility, shared rules)

`completeRow(model, input, environment)`:

- unknown fields, and a value for a generated field → `Validation`;
- generated fields are null (the server's insert fills them in, and its upsert brings the values);
- `@updatedAt` fields default to `environment.now()`;
- other fields use their IR default: `now` → `environment.now()`, `uuid` → a new uuid (below), `value` → the value; nullable fields default to null; otherwise `Validation`;
- `id` = `idFrom` fields joined with `|`, else the given id, else a new uuid for the `id` field.

A new uuid for a field is `environment.newId()` (UUIDv7), after `<prefix>_` when the field has a `prefix`.

`completeUpdate(model, data, current, environment)`, applied to every update and draft before it reaches the core:

- when `data` sets a field of the model's `updatedAt` list, or changes no other field of `current`, `data` is unchanged;
- otherwise each `updatedAt` field `data` doesn't set becomes `environment.now()`, so the operation sent to the server carries it.

The server keeps the value a client sends and stamps `updatedAt` fields itself only on updates made on the server (system writes). Undo and redo restore the recorded values and are not stamped again.

### 4.2 Drafts

- `setDraft(model, id, data)` records unsaved values (`NotFound` if the row isn't visible; `Validation` for unknown fields, `id` or generated fields).
- Inside an open transaction, the row is included in it and its draft is saved when the transaction seals.
- `revertDraft` drops the draft.
- `includeDraft` adds a row's draft to the open transaction.
- `abort` drops the drafts of rows included in the aborted transaction.

### 4.3 Previews (client-local, never on the wire)

A transaction begun in mode `preview` is a local-only overlay, e.g. the optimistic preview of a call to the app's own backend (`$action` with `optimistic`). It expands and replays like any transaction, ordered with the others by when it began, so visible rows show its effects on top of server state, and server rows that arrive meanwhile stay under it. It differs in that:

- it is never in the outbox, never counted as pending, never confirmed or rejected, and never persisted (it changes no `base`);
- it records no undo entry;
- `setDraft` inside it applies the values at once as an `update` operation, and `includeDraft` does nothing, so a row's own unsaved draft stays out of the preview; a preview's `delete` keeps the deleted rows' drafts;
- a lost group (§7) and `clear` drop it without settling it;
- **discardPreview(transactionId)** removes it and recomputes the rows it touched: rows only it created are gone, others show their server state and remaining transactions again.

A shell runs a preview's writes without the read-only check (nothing is sent) and discards the preview when the backend call fails or once a pull that started after the call has completed.

## 5. Archived

`archived(row)` = `visible` and (own `archivedAt` ≠ null, or any cascading parent row, through a non-null foreign key, is visible and archived). It is recomputed when the row changes, and propagated to cascading children (through the bucket on their foreign key) whenever it flips. A row ingested or received before a cascading parent is updated when the parent arrives.

## 6. Undo and redo

A sealed transaction with undo steps creates an entry `{ transactionIds, steps }`:

| Mode | Where the entry goes |
|---|---|
| `normal` | the open undo group, if any; otherwise the undo stack (capped at `undoLimit`, default 100; the oldest is dropped), and the redo stack is cleared |
| `undo` | the redo stack |
| `redo` | the undo stack |
| `replay` (outbox restore) | none |
| `preview` (§4.3) | none |

`undo(transactionId)` pops an entry and builds inverse operations, walking its steps from last to first:

- **update(before, after):** for each field, if the row is visible and its current value equals `after` → restore `before`. Otherwise skip, and report `{model, id, field}` (or `field: "*"` if the row is gone), unless the step is silent.
- **delete:** only if the row is visible.
- **restore:** only rows not visible.
- **unarchive:** if the row is visible; otherwise report `archivedAt`.
- **archive:** if the row is visible.

The operations are then committed as transaction `transactionId` in mode `undo`, skipping any operation whose row is no longer visible by the time it applies (a cascade earlier in the same undo removed it). `redo` is the same with the redo stack and mode `redo`. A rejected transaction removes every entry that contains it.

## 7. Server input

**ingest(model, rows)** takes wire rows `[...fields, revision, groups, fieldGroups]`; `revision` defaults to 1, `groups` and `fieldGroups` to null. When `fieldGroups` is given, every restricted field it doesn't list is *hidden*: stored as undefined, whatever the slot held. For each row:

- **Known row:** if `revision` > the row's `revision` → set `base`, `revision`, `groups`, `fieldGroups`, then recompute. If `revision` equals the row's `revision` and groups are given → update groups; when `fieldGroups` is given too, set it, and if the set of fields it lists changed, set `base` to the row and recompute (a re-delivery that reveals or hides restricted fields).
- **Unknown row:** skip it if a tombstone ≥ `revision` or a moved mark > `revision` exists. Otherwise create it visible with `base` = row. New rows are reported as a model *reset*, not per row.

**receive(packet)** handles the actions in order, then `confirmed`, then `rejected`, then sets `syncId` if the packet carries one. A packet's `covered` load keys (rows of newly granted groups and their eager-relation cascade) are marked covered after its leading `groups` actions and before the rest, so the upserts that follow are kept and the coverage survives the groups change.

- **groups(add, remove):** update the viewer's groups.
  - If any were removed, *evict*: every row with non-null `groups` and a `base` whose groups no longer intersect the viewer's gets `base = null` and `revision = 0`, and each of its sealed pending transactions not sent yet (`base` null) is settled with rejection `AccessLost`: the whole transaction is refused, including its operations on rows the viewer still reads. A sent transaction may already be applied; it stays pending until the server settles it.
  - Then *hide*: in every remaining row with non-null `fieldGroups` and a `base`, each restricted field none of whose groups the viewer still holds is dropped from `fieldGroups` and hidden in `base` (undefined); the row is recomputed and persisted. The row stays.
  - If any were added or removed, drop all coverage.
- **invalidate(model):** report `reload: [model]`. The shell then calls `startReload` (bumps the model's generation), fetches the rows (each received row is stamped with the generation) as a load (below), and calls `finishReload`, which sets `base = null, revision = 0` on rows not seen. An eager model is fetched whole; a lazy one by `reloadLoads(model)`: the coverage it has, plus `(model, "id", id)` for every row with a `base` no coverage includes. When it lists nothing there is nothing to fetch.
- **Replacing reload:** when the server can't catch the replica up (it pruned its log past the replica's `syncId`, or was restored from a backup, so its revisions may be lower than the held ones) the shell reloads every model with `startReload(model, replace)`. It also forgets the model's tombstones and moved marks, and until `finishReload` the first copy of each row the reload sees replaces the held `base` and `revision` whatever the revisions; later copies in the same reload follow the usual rules.
- **upsert(model, id, revision, row, groups?):**
  - skip if a tombstone ≥ `revision` exists, or the row is unknown and a moved mark > `revision` exists;
  - skip an unknown row of a lazy model (§1) unless a coverage matches it: the whole-model coverage, or `(model, field, row[field])` for one of its `loadKeys`. While a load is in flight, a skipped upsert is kept and applied again (with the same rule) when the load finishes, as the load's coverage may now match it;
  - unknown row → create it visible;
  - known row with `revision` > its `revision` → set `base`, `revision` and `groups` (if given);
  - known row with equal `revision` and groups given → update groups, and `fieldGroups` as for **ingest**.
  - `fieldGroups` (when given) hides the restricted fields it doesn't list, as for **ingest**.
- **delete(model, id, revision, moved: true):** moved mark = max(existing, `revision`); if the row is known and `revision` > its `revision`: `base = null, revision = revision`. No tombstone, no cascade. The mark keeps out older copies still on their way (a load answer computed before the move); a later grant delivers the row at the moved revision or later, so equal revisions pass.
- **delete(model, id, revision):** tombstone = max(existing, `revision`). The row gets `base = null` and `revision = max(revision, row.revision)`, and the same applies recursively to its cascading children (each also tombstoned).
- **confirmed / rejected:** settle the transaction: remove it and its effects, and recompute the touched rows. On rejection, also drop its undo entries. Settlements are reported in order.

**load(state)** ingests the persisted rows (in schema model order, without reporting persistence), sets `groups` and `syncId`, then commits each outbox transaction again in mode `replay` with its original `clientId`, **re-expanding its operations against the loaded rows**. An operation that no longer applies locally is kept in the transaction without local effects; the server decides.

**Coverage:** `markCovered(model, field, key)` records that every visible row of `(model, field = key)` is present (`field` null means the whole model). Which coverage a read needs is in §1.

**Loads:** a fetch of lazy rows is bracketed by `beginLoad()`, which returns a ticket (the server clock), and `finishLoad(ticket, result)`. `result` is the server's `{ actions, covered }` with the requested load keys added to `covered`, or null when the fetch failed. `finishLoad` marks every `covered` load key, applies `actions` like `receive` but without the upsert skip above (the rows were asked for), then drops (`base = null, revision = 0`) every row with a `base` that matches a `covered` key by its `base`, isn't among the answer's upserts, and that the server last sent at or before `ticket`: the answer is newer, so the row left that key or the viewer's reach. Then it applies the upserts skipped during the load again. Several loads may be in flight; the skipped upserts are dropped when the last one finishes.

## 8. Change sets and conformance

Each call's effects are collected until `take()`, which returns:

- `rows`: per row, its state before the change set (data, visible, archived), coalesced;
- `resets`: models with bulk-ingested new rows;
- `settled`: in order;
- `drafts`: rows whose draft changed;
- `coverage`: changed coverage keys;
- `reload`: invalidated models;
- `groups`: whether a `groups` action added or removed groups. The shell revalidates what it learned under the old groups: every observed lazy read (a collection, or a `get(id)` of a missing row) asks for its coverage again at once, unobserved ones on their next read; answered server queries are asked again (at once while observed); and the answer to a load or query page requested before the change is discarded and asked again, since it may hold rows the viewer lost or miss rows it gained;
- `persist`: server-confirmed rows (`{model, id, row: base | null, revision, groups}`, plus `fieldGroups` when the row has them) plus the current `syncId` and `groups`, or null when nothing changed that needs persisting.

A conformance vector (`spec/vector.schema.json`) lists steps. After each step, the implementation calls `take()` and compares this observation with `expect`, using a canonical JSON comparison with sorted keys:

- `error`: the step's error code or null;
- `visible`: visible rows per model, sorted by id, as field arrays (a hidden restricted field shows as null; `persist`'s `fieldGroups` tells it apart); models without visible rows are omitted;
- `archived`: sorted `model:id`;
- `drafts`: `model:id` → field → value;
- `outbox`: wire transactions in commit order;
- `settled`;
- `persist`: rows sorted by model then id;
- `syncId`;
- `groups`: sorted;
- `canUndo` / `canRedo`;
- `skipped` (undo and redo) and `unloaded` (commits containing a delete), when present;
- `reload`.

Step kinds: `ingest`, `commit` (with optional mode), `draft`, `revertDraft`, `discardPreview`, `save` (begin, `includeDraft` the listed rows, seal), `receive`, `undo`, `redo`, `undoGroup` (nested steps, observed once), `markCovered`, `beginLoad`, `finishLoad`, `reload` (`startReload`, `beginLoad`, `finishLoad` with the packet's actions, `finishReload`) and `load`. A vector with `load` (`"lazy"` or `"all"`) runs against a replica created with that option.

## 9. Predicates (`where`)

One evaluator decides which rows match a `where`, for local collections, for the local half of server queries, and as the reference the server's SQL agrees with. A `where` object becomes a list of clauses, all of which must hold: conditions `{ field, op, value, mode? }`, and for its `or` key (a list of `where` objects without `or`) one clause `{ or: [conditions…] }` that holds when every condition of at least one alternative does (`or: []` holds for nothing).

- a value → `is`; a list → `in`; an object → one condition per operator (`{ gte: 2, lt: 5 }`), with `mode` applying to its text operators.
- Supported operators per field kind: JSON none; boolean `is`, `in`; number, timestamp and decimal also `gt`, `gte`, `lt`, `lte`; text kinds (`id`, `string`, `uuid`, `enum`) also `contains`, `startsWith`, `endsWith`. An unknown field, an unsupported operator, a value of the wrong type, or `mode` on anything but a text operator is a `Validation` error.
- `is: null` matches null; `in` matches null only when the list holds null; ranges and text operators never match null.
- Decimals (strings) compare by number; text by UTF-16 code unit; numbers, timestamps and booleans as such.
- Text operators match literally. `mode: "insensitive"` lowercases both sides (`toLowerCase`).

Ordering uses the same comparison, with nulls first; a descending order reverses it; ties go by id.

## 10. Load tracking (eviction)

A replica created with `trackLoads` records each `finishLoad` as a load: the coverage keys it completed and the rows it delivered, with a last-used counter (`touchLoad`, `touchCoverage`, `touchRow` — the loads holding a row — and every load added to it bump it). `finishLoad(result, { into })` adds to an existing load (a server query's further pages) and returns the load's id; a load with neither coverage nor rows isn't recorded. Coverage from `markCovered` (bootstraps) is permanent.

`evict(maxRows, keep)` drops loads, least recently used first and skipping those `keep` names, until at most `maxRows` rows are held. Dropping a load removes each coverage key no other remaining load completed (and that isn't permanent), then every row the load delivered or a removed key matched, except rows another remaining load delivered, rows a remaining coverage matches, rows of eager models (unless every model is lazy), and rows with pending transactions or drafts. Dropped rows are persisted as deleted (`row: null`, `revision: 0`), so a later load fetches them again; removed coverage is reported in `coverage`. `loadsHolding(row)` names the loads whose dropping could remove a row (they delivered it, or completed a coverage key that matches it). Shells keep every load that holds a row something observes: a row whose atoms (fields, `archived`, `dirty`, or a `get(id)` read) are observed, or a row an observed collection shows; plus the loads that completed an observed collection's coverage and an observed server query's pages. Only loads nothing observes are dropped.
