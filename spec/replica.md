# Replica semantics (spec v3)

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
| `stamp` | the stream position of the action that brought `base`, or the head a read answered it at (0 when none) |
| `hidden` | the restricted fields the viewer can't read (undefined in `base`), or null |
| `transactions` | pending local transactions that touch the row, in commit order |
| `draft` | unsaved field values (field index → value), or none |
| `data`, `visible` | the visible state, derived (§3) |
| `archived` | effectively archived, derived (§5) |

A row is *known* while it has a `base`, a pending transaction or a draft. Otherwise it is forgotten: removed from its table and its index buckets.

The replica also holds:

- the viewer's `tokens`, the access plan (`plan`) and the hash of the plan the stream says is current (`planHash`), plus the plans it has seen by hash and the hashes it moved away from;
- `syncId`, the last stream position applied; its stamp (the number before the dash) is the replica's *cursor*;
- tombstones (`model:id` → stamp of the last removal) and absent marks (`model:id` → the stamp of a read that answered the id missing);
- *staged* rows (kept only through a parent that isn't on the device, §7.3);
- `tokensChangedAt` (the position where the tokens last changed) and `baseline` (the stamp of the last full revalidation): answers read before either are stale;
- `requestGeneration`, advanced by every full revalidation applied and every change of the viewer's tokens: an answer to a request sent in an earlier generation is stale even at the same stamp (read before the full one, or before a session changed a claim at a position without a log entry, it may hold older rows or tokens);
- whether a full revalidation is pending, the packets waiting for it, and the revalidations deferred behind it;
- revalidation requests and replays in flight, coverage keys (§7.6), the pending transactions in commit order, and the undo and redo stacks (§6).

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
- lost access (§7.3) and `clear` drop it without settling it;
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

Every server copy of a row carries a **stamp**: the stream position of the action that brought it, or the head a read (bootstrap, load, revalidation, server query, force sync) answered it at. Removals leave **tombstones** by stamp. A copy older than the held one or than a tombstone loses; at the same stamp only an answer wins (§7.1). So an older copy never overwrites a newer one, whatever order the stream and answers arrive in.

### 7.1 Applying a server copy

`applyServerRow(model, id, row, stamp, hidden, authoritative, fromStream)`:

- unless a replacing reload sees the row for the first time (§7.7): skip when a tombstone > `stamp` exists, or one = `stamp` and the copy is not `authoritative`; skip when the held `base` has a stamp > `stamp`, or = `stamp` and the copy is not `authoritative`;
- `fromStream` (a pushed upsert) of a lazy model's row the replica doesn't hold (no `base`, no pending transaction) is kept only when it is *wanted*: a coverage key includes it (the whole model, or the value of one of its `loadKeys`), or it is the parent row of a covered collection (`(child, fk, its id)`);
- each field `hidden` names is stored as undefined; the absent mark goes; `base`, `stamp` and `hidden` are set and the row recomputed (a new row is created visible);
- a lazy row that appears adds `model:id` to the stream's interest (§7.6);
- the result is *appeared* for a row new to the device, or a row whose routing fields changed (the fields the plan reads on it: token columns, conditions, edge columns, and the fields children's parent conditions read). Appeared rows are revalidated below (§7.4).

**ingest(model, rows)** takes wire rows `[...fields, stamp, hidden?]` and applies each authoritatively. New rows are reported as a model *reset*, not per row.

**setAccess(tokens, planHash, plan?)** (a bootstrap's `meta`): records the plan, adopts `planHash` (§7.5) and replaces the tokens.

### 7.2 receive(packet)

While a full revalidation is pending, the packet waits (it is applied, in order, when the revalidation lands). Otherwise the actions apply in order:

- **upsert(model, id, stamp, row, hidden?):** `applyServerRow(…, authoritative: false, fromStream: true)`.
- **delete(model, id, stamp):** unless the held copy is newer: tombstone = max(existing, `stamp`), the row is unstaged and its `base` goes (persisted as deleted when there was none). When held rows point at it, evaluation runs now (§7.3), so a parent's removal cascades before later actions could make its dependents look supported again.
- **tokens(add, remove):** update the tokens. When any were removed, evaluation runs now: rows that depended on a lost token go even if a later action of the same batch brings it back (actions routed while it was gone never reached the replica).
- **invalidate(models, lazyOnly?):** those models are revalidated (§7.4); with `lazyOnly` (rows that may have become readable through a parent) only the lazy ones, since a model held whole gets those rows with the parent.
- **plan(hash):** adopt it (§7.5); everything is revalidated before anything else applies.

Then `confirmed`, then `rejected` settle transactions, and `syncId` moves when the packet carries a position at or past the cursor. A token change records its position in `tokensChangedAt`: the packet's position, or, for a packet without one (a pull's `actions` line), the next packet with a position at or past the cursor, including one at the cursor itself (a pull ends at the position it started from when nothing was logged meanwhile), or a barrier's answer there. Until then every answer counts as stale. Finally the replica evaluates and asks for what the batch calls for (§7.3, §7.4).

**advance(syncId)** (a barrier's answer: the stream reached `syncId` with nothing for this replica) moves `syncId` forward, except while a full revalidation is pending.

### 7.3 Evaluation

The replica evaluates the access plan (`docs/sync-architecture.md` §5) over the rows it holds (their `base`), with the viewer's tokens, whenever `plan` is the plan the stream says is current:

- Each model's read **terms** are alternatives; a term holds when all its **atoms** do. Token atoms name a token the row's own columns give (`kind|row[column]`, which is also how a column compared with a claim's values reads, `claim:<name>|row[column]`; `kind|row.id`, `kind|*`, `claim:<name>|*`, `public|*`, `authenticated|*`) that the viewer must hold; `deny` atoms one it must not hold; `local` atoms a condition on the row's columns (comparisons with the viewer's id hold only for a signed-in viewer, whose id is its `user|<id>` token); `edge` atoms that the parent the foreign key points at is visible; `parent` atoms a condition on that parent.
- Visibility is a **least fixpoint**: rows passing a term without edges are roots, rows passing through edges must be reachable from a root. Models are visited in the plan's order, rows in insertion order, until nothing changes.
- A parent that isn't on the device passes, unless it is known gone for that row (a tombstone or absent mark at or after the row's own stamp, and no `base`): the row is then *pending*, as is a row held only through a pending parent. A row the server sent after its parent left was readable then, so the parent may be back.
- The result is the least fixpoint whatever the order rows are visited in: a row first found pending becomes certain once one of its terms passes. Replicas may evaluate incrementally (only the rows a change can reach), with the same result.
- A restricted field is readable when its row is visible and one of the field's terms holds.

After evaluation:

- **Staging:** pending rows that weren't staged are staged and read again by id (one revalidation); staged rows that are no longer pending are unstaged. While its support was uncertain, the row's own changes may have been routed elsewhere, so the answer decides.
- **Dropping:** every held row evaluation doesn't keep is tombstoned at the position just applied (the action's stamp, or the cursor) and loses its `base`; its sealed transactions not sent yet are settled `AccessLost`. An answer read before that position can't bring it back; later answers and actions can. Restricted fields the viewer no longer reads are hidden (undefined in `base`) and persisted.
- **Missing parents:** for pending rows, the parents not on the device and not read missing at or after the row's stamp are read by id (an id the answer lacks is marked absent at its stamp).

### 7.4 Revalidation

The replica asks for reads with `POST …/revalidate` (`spec/protocol.md`, "Revalidation"): each request has an id and items (a load key, ids of one model, the rows of `models` a token grants, or the rows of `models` below a row). For items that name held rows (keys and ids) it sends the **digest** of those rows: the XOR of a 64-bit FNV-1a hash per row of `model`, `id` and the row's canonical encoding (field values in order as a JSON array, object keys sorted, hidden fields as `~`). The server answers `same` for an item whose rows hash the same.

What triggers a revalidation, after evaluation:

- a **plan change**: a *full* revalidation, which blocks the stream (packets wait) and covers the eager models whole, every lazy coverage key and every held lazy row by id;
- an **invalidation**, or lost tokens that a deny atom names (rows it kept out may be readable now): those models, eager ones whole, lazy ones by coverage key and held id (each key's held rows are read by id too: a row a key no longer returns may have moved);
- **gained tokens**: for each, the rows of the eager models it grants (`token` item, with the tokens the replica held before the batch as `heldBefore`), and every lazy model's coverage keys and held rows;
- **appeared** rows: the eager models below them (`subtree` items, one request per batch), and their held subtrees and the coverage keys of collections under them (by id and key, one request per batch). Rows a full revalidation brought are exempt (it read everything held, and answers to requests sent before it are asked again), except ancestors of held rows whose copy is newer than its stamp: the answer didn't replace those, and they were evaluated against older parents.

**answer(id, result)** applies an answer read at `result.stamp`, once the shell saw the stream reach that stamp:

- while a full revalidation is pending, other answers are deferred and asked again after it;
- an answer no newer than the cursor that names other tokens than the replica's (read under the requests' session, which the stream's doesn't match) calls `onSessionDiverged` before its tokens are adopted: a live client reconnects its socket;
- a **stale** answer (read before `tokensChangedAt` or `baseline`, to a request sent before the last full revalidation, under a plan the replica moved away from, or while a token change waits for its position) is asked again;
- otherwise each item's rows apply authoritatively. For lazy models an answer keeps only rows still held, covered, asked for by id, or wanted, plus the ancestors they need (the answer ships every readable ancestor). Held rows of a key item that the answer doesn't return, and requested ids it doesn't return, are removed: tombstoned at the answer's stamp, unless a newer copy arrived since; an id never held gets an absent mark. A `same` item keeps its rows. The answer's `covered` keys of lazy models are marked covered before its rows apply, so the rows of those cascades are kept;
- tokens the viewer holds that the answer lacks are lost, whatever the cursor (as in §7.2): no tokens action came between its stamp and the cursor (it would be stale), so a difference is the session's own (a claim it lost); tokens the answer adds come with the stream (a socket's session can lag the requests'), except that a full revalidation at the cursor replaces the viewer's tokens with its own;
- a full revalidation sets `baseline`, adopts the answer's plan and moves `syncId` to the answer's position; then the deferred requests are asked again and the waiting packets apply.

A request that failed is sent again with `retry(id)` (with fresh digests).

### 7.5 Plans

`adoptPlan(hash)` records the previous hash as one the replica moved away from, sets `planHash`, and takes the plan with that hash when the replica has it (a `meta`, a packet's or an answer's `plan`). Evaluation waits while `plan` isn't the current one.

### 7.6 Loads, interest and replays

**Coverage:** `markCovered(model, field, key)` records that every visible row of `(model, field = key)` is present (`field` null means the whole model); which coverage a read needs is in §1.

**finishLoad(result, { into?, ids?, askedAt? })** applies a load's answer (`LoadResult`: upserts, `covered`, `stamp`, the viewer's `tokens` at the read, `planHash`), once the stream reached `stamp`. A null result (the fetch failed) does nothing. While a full revalidation is pending, or when the answer is stale (including `askedAt`, the `requestGeneration` the shell read when it sent the load, below the current one), nothing applies and the outcome is `retry`. Otherwise tokens the answer lacks are lost (as a revalidation's), every `covered` key is marked covered, the upserts apply authoritatively, and held rows of a covered key the answer doesn't return that the server sent at or before `stamp` are removed. `ids` (force sync) removes the requested ids it doesn't return, as for an ids item.

**Interest** (lazy models): the stream sends a lazy client only changes of the **addresses** it wants: `model:id` for held and locally created rows, coverage keys (`model:*`, `model.field=value`), and for a collection under a parent, the parent row. The replica reports addresses it adds in the change set; `interest()` returns the whole set (or undefined when no model is lazy).

**Replays:** an answer read behind the stream (`stamp` < cursor) missed the changes its rows received in between, which the stream filtered out while the replica had no interest in them. For its lazy rows and keys the replica asks for a **replay**: `{ id, addresses, since: stamp, tokens }`. **applyReplay(result)** applies the actions at or before the cursor (later ones the stream delivers): upserts of held or wanted rows, and deletes. A replay whose log was pruned (`actions` null) starts a non-blocking full revalidation; one that saw the tokens change revalidates the answer's keys and rows, and one that saw an invalidation revalidates those models' keys and rows. The rows the replay itself brought count as the answer's rows (a row it brought and moved out of the answer's key is revalidated by id).


### 7.7 Reloads and settlement

**Replacing reload:** when the server was restored from a backup, the shell reloads with `startReload(model)` (bumps the generation, forgets the model's tombstones and absent marks), ingests what the fresh bootstrap delivers (the first copy of each row replaces the held one whatever the stamps), and `finishReload(model, generation)` drops rows the reload didn't see. Lazy models are revalidated.

**confirmed / rejected:** settle the transaction: remove it and its effects, and recompute the touched rows. On rejection, also drop its undo entries. Settlements are reported in order.

**load(state)** ingests the persisted rows (in schema model order, without reporting persistence), restores `tokens`, the plan and `syncId`, then commits each outbox transaction again in mode `replay` with its original `clientId`, **re-expanding its operations against the loaded rows**. An operation that no longer applies locally is kept in the transaction without local effects; the server decides.

## 8. Change sets and conformance

Each call's effects are collected until `take()`, which returns:

- `rows`: per row, its state before the change set (data, visible, archived), coalesced;
- `resets`: models with bulk-ingested new rows;
- `settled`: in order;
- `drafts`: rows whose draft changed;
- `coverage`: changed coverage keys;
- `tokens`: whether the viewer's tokens changed (the shell asks answered server queries again);
- `requests`: revalidations to send, by id;
- `interest`: addresses added to the stream's interest, and replays to ask for, or null;
- `persist`: server-confirmed rows (`{model, id, row: base | null, stamp}`, plus `hidden` when the row has hidden fields), the current `syncId`, `tokens` and plan, or null when nothing changed that needs persisting.

A conformance vector (`spec/vector.schema.json`) lists steps. After each step, the implementation calls `take()` and compares this observation with `expect`, using a canonical JSON comparison with sorted keys:

- `error`: the step's error code or null;
- `visible`: visible rows per model, sorted by id, as field arrays (a hidden restricted field shows as null; `persist`'s `hidden` tells it apart); models without visible rows are omitted;
- `archived`: sorted `model:id`;
- `drafts`: `model:id` → field → value;
- `outbox`: wire transactions in commit order, without `baseSyncId`;
- `settled`;
- `persist`: rows sorted by model then id;
- `syncId`;
- `tokens`: sorted;
- `canUndo` / `canRedo`;
- `skipped` (undo and redo), `unloaded` (commits containing a delete) and `retry` (a load answer to ask again), when present;
- `requests`: `{ id, request }` with the request's `items`, `digests` (when any) and `planHash`;
- `interest`: `{ add (sorted), replays }` or null.

Step kinds: `ingest`, `commit` (with optional mode), `draft`, `revertDraft`, `discardPreview`, `save` (begin, `includeDraft` the listed rows, seal), `receive`, `undo`, `redo`, `undoGroup` (nested steps, observed once), `markCovered`, `access` (`setAccess`), `finishLoad` (with optional `ids`), `answer`, `retry`, `replay`, `advance`, `reload` (`startReload`, `ingest` the rows, `finishReload`) and `load`. A vector with `load` (`"lazy"` or `"all"`) runs against a replica created with that option.

## 9. Predicates (`where`)

One evaluator decides which rows match a `where`, for local collections, for the local half of server queries, and as the reference the server's SQL agrees with. A `where` object becomes a list of clauses, all of which must hold: conditions `{ field, op, value, mode? }`, and for its `or` key (a list of `where` objects without `or`) one clause `{ or: [conditions…] }` that holds when every condition of at least one alternative does (`or: []` holds for nothing).

- a value → `is`; a list → `in`; an object → one condition per operator (`{ gte: 2, lt: 5 }`), with `mode` applying to its text operators.
- Supported operators per field kind: JSON none; boolean `is`, `in`; number, timestamp and decimal also `gt`, `gte`, `lt`, `lte`; text kinds (`id`, `string`, `uuid`, `enum`) also `contains`, `startsWith`, `endsWith`. An unknown field, an unsupported operator, a value of the wrong type, or `mode` on anything but a text operator is a `Validation` error.
- `is: null` matches null; `in` matches null only when the list holds null; ranges and text operators never match null.
- Decimals (strings) compare by number; text by UTF-16 code unit; numbers, timestamps and booleans as such.
- Text operators match literally. `mode: "insensitive"` lowercases both sides (`toLowerCase`).

Ordering uses the same comparison, with nulls first; a descending order reverses it; ties go by id.

## 10. Load tracking (eviction)

A replica created with `trackLoads` records each applied `finishLoad` as a load: the coverage keys it completed and the rows it delivered, with a last-used counter (`touchLoad`, `touchCoverage`, `touchRow` (the loads holding a row) and every load added to it bump it). `finishLoad(result, { into })` adds to an existing load (a server query's further pages) and returns the load's id; a load with neither coverage nor rows isn't recorded. Coverage from `markCovered` (bootstraps) is permanent.

`evict(maxRows, keep)` drops loads, least recently used first and skipping those `keep` names, until at most `maxRows` rows are held. Dropping a load removes each coverage key no other remaining load completed (and that isn't permanent), then every row the load delivered or a removed key matched, except rows another remaining load delivered, rows a remaining coverage matches, rows of eager models (unless every model is lazy), and rows with pending transactions or drafts. Dropped rows are persisted as deleted (`row: null`, `stamp: 0`), so a later load fetches them again; removed coverage is reported in `coverage`. `loadsHolding(row)` names the loads whose dropping could remove a row (they delivered it, or completed a coverage key that matches it). Shells keep every load that holds a row something observes: a row whose atoms (fields, `archived`, `dirty`, or a `get(id)` read) are observed, or a row an observed collection shows; plus the loads that completed an observed collection's coverage and an observed server query's pages. Only loads nothing observes are dropped.
