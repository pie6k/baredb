# Wire protocol v2

JSON everywhere; streams are NDJSON (one JSON value per line). Message shapes are in `protocol.schema.json`, and the server's output is validated against it in tests. Version: `PROTOCOL_VERSION = 2`, sent in `meta`, the client's `hello` and pull requests. A server answers a mismatched version with an `error` (`code: "ProtocolMismatch"`). A schema hash mismatch makes the client stop with `SchemaOutdated` and reload.

## Encoding

- **Rows down** (server → client) are arrays in schema field order (`clientdb.schema.json`, `id` first): `upsert.row`. Bootstrap rows are wire rows `[...fields, revision, groups]`, followed by `fieldGroups` for models with restricted fields (below).
- **Restricted fields** (`restricted: true` in the schema) reach only the viewers their field read rule allows. Every row of a model with restricted fields carries `fieldGroups` (`upsert.fieldGroups`, or the wire row's last element): the restricted fields the viewer reads, each with the viewer's groups through which it reads it. A restricted field missing from `fieldGroups` is **hidden**: its slot in the row is null, and a client stores it as undefined (not as the value null). A row without `fieldGroups` is taken as sent.
- **Operations up** (client → server) are keyed by field name. The server validates every name, and a client built against another schema version can't silently write the wrong column.
- Timestamps are epoch milliseconds; decimals are strings (`"49.00"`); JSON fields carry any JSON value.
- **Generated fields** (`generated: true` in the schema) are filled in by the database. A client's `create` carries them as null and its `update` never names them; the server refuses either otherwise (`Validation`). The upsert of the created row carries the generated values.

## Endpoints (base URL `…/sync`)

| Request | Response |
|---|---|
| `GET /bootstrap[?models=a,b][?load=lazy\|all]` | NDJSON: `meta`; then per `eager` model, `rows`* and `done`; then the eager-relation cascade under those rows (`rows`* per model, without `done`) and one `covered` with its load keys; then `end`. With `models`, only those models are sent (a client refetching models whose hash changed), without a cascade. With `load=lazy`, only `meta` and `end` (a client that loads every model when it is read). With `load=all`, every model the session reads, each as an eager model is sent (see [Load modes](#load-modes)). |
| `POST /pull`, body `PullRequest` | NDJSON: `meta`; `actions`* (group delta, rows of newly granted groups with their eager-relation cascade, the log range compacted to the latest action per row; the first `actions` line carries the cascade's `covered`); `end` with `syncId`, `confirmed`, `rejected`. Or `reset` when the server can't catch the client up from `since` (see [Starting over](#starting-over)); its pushed `transactions` are then not applied. Otherwise pushed `transactions` are applied before pulling. |
| `POST /push`, body `{ clientId, transactions }` | `{ results: [{ clientTransactionId, ok, duplicate?, rejection? }] }` |
| `GET /partial?model=&field=&key=` | `LoadResult` JSON `{ actions, covered }`: `upsert` actions for the visible rows of `(model, field = key)` (or the whole model without `field`) and the eager-relation cascade under them; `covered` lists the load keys the response delivered completely (see below). `field` must be one of the model's `loadKeys`; other loads return nothing. |
| `POST /partial`, body `{ loads: [{ model, field, key }] }` | The same for several loads at once (a client's reads in one tick), rows deduplicated; one cascade row limit for the whole response |
| `POST /force-sync`, body `ForceSyncRequest` | `ForceSyncResult` JSON `{ actions, covered, repaired, missing }`: repairs rows a backend wrote without the server noticing (see [Force sync](#force-sync)). |
| `POST /query`, body `QueryRequest` | `QueryResult` JSON `{ actions, covered, ids, cursor }`: one page of a server query (see below). Outside the model's query rules: 403 `{ t: "error", code: "Forbidden", message }`; malformed or over `maxLimit`: 400 with `code: "Validation"`. |
| `WS /live` | client sends `hello` (a `Hello`), then `transactions`, `token` to renew a sync token, and `sync` barriers; server sends `hello` (the verified session) first, then `packet`, `session`, `synced` and `error`; or, after its `hello`, `reset` and closes the socket (see [Starting over](#starting-over)) |
| `GET /token` | `{ token, expiresAt }`: a short-lived sync token carrying the verified session (servers with `tokens`) |

A request the session may not make (a load mode beyond the session's, or a force sync without the permission) is answered 403 `{ t: "error", code: "NotAllowed", permission: "load" | "forceSync", message }`; on a WebSocket, the server sends that `error` and closes the socket with code 4403. The client stops instead of retrying.

With inline sequencing (the default for HTTP servers), bootstraps, pulls, partial loads and queries first sequence pending changes (capture triggers and external tables), so a server without a background sequencer still answers from current data.

### Sync barriers

A client that must observe everything the server committed before some moment (`$sync()`, the sync after `$action`) asks with a request that **starts after that moment**: a pull over HTTP, or on a live socket a barrier, `{ t: "sync", id }` with an id of its choosing. The server answers `{ t: "synced", id }` once:

1. the transactions the socket sent before the barrier are applied (their confirmations or rejections are sent first);
2. pending changes are sequenced, as for an HTTP request with inline sequencing;
3. every log entry up to the head at that point is delivered on this socket.

Every packet the barrier covers therefore arrives before `synced`. A barrier sent before the connection is ready waits for it, in order with the socket's `transactions`. When the socket closes before `synced`, the client pulls over HTTP instead.

**Auth:** HTTP requests send `Authorization: Bearer <token>`. Browsers send `?token=` on the WebSocket because they can't set WebSocket headers; native clients send the header there too. The server reads `?token=` on WebSocket upgrades only, never on plain HTTP requests. POST bodies are `Content-Type: application/json`; others are refused with 415. Cookies work for same-origin HTTP and same-origin WebSockets; a WebSocket from another origin needs a sync token or an origin that `cors` allows (403 otherwise). The server derives the session from these credentials only, and reports it back in every `meta` (and in the WebSocket `hello`) as three fields:

- `viewer`: `{ model, id }` for a row of the viewer model, or `null` for anonymous sessions.
- `claims`: the names of the claims granted to the session, sorted.
- `readOnly`: the server refuses the session's writes. Anonymous sessions are always read-only.

Two more facts about the session stay on the server: the most it may load at once (`load`, see [Load modes](#load-modes)) and whether it may force sync rows (`forceSync`).

Clients never send their viewer; stored local data belongs to the viewer it was stored for, and a client that sees another viewer deletes it. A client refuses writes locally while its session is read-only.

### Starting over

A `syncId` is an opaque log position: the entry's sequence number and a random nonce the server drew for that entry (`"42-k3J9xq0a"`), or `"0"` before the first entry. Clients store it and send it back unchanged. The server catches a client up from its `since` through the log. It can't when it never issued `since`, when `since` is ahead of the log's head, when the log no longer holds the entry at `since` with the same nonce (the database was restored from a backup and wrote other entries under the same numbers), or when `since` is older than the oldest log entry it keeps (`retention.log` pruned the entries in between; pruning keeps the entry just before the oldest one it must keep, so its nonce can be checked). It then answers a pull with a single `reset` line, and a socket's `hello` with `reset` before closing the socket. The client starts over: it bootstraps again, replaces the server state of the models it bootstrapped and reloads the loaded parts of the others, taking the server's rows whatever their revisions (a restored server's revisions may be lower than the client's), then pulls or reconnects from the new `syncId`. The server applies nothing a refused request or socket sent: a pull answered with `reset` applies none of its `transactions`, and a socket whose `hello` is answered with `reset` none of its `transactions` messages. The client's unsent and unconfirmed transactions stay in the outbox and are sent again from the new position (see [Resent transactions](#resent-transactions)).

### Server failures

A database failure that says nothing about the request (a lost connection, a shutdown, a timeout, contention that outlasted the server's retries) never becomes a rejection. HTTP requests are answered 503 `{ t: "error", code: "Unavailable", message }` (a pull's stream fails instead when it already started); a live socket is closed with code 1011. A socket is also closed with 1011 when delivering a log entry to it fails, so it never skips one. The client keeps its transactions and retries: it pulls again, or reconnects from the last `syncId` it received and sends its unconfirmed transactions again (see [Resent transactions](#resent-transactions)).

### Resent transactions

A client sends each transaction until it is confirmed or rejected, so the server can receive it again after applying it (the answer was lost). The server keeps the id of every transaction it applied, `(clientId, clientTransactionId)`, and confirms a resend without applying it again. It deletes those ids after `retention.transactions` (at least `retention.log`; default the longer of `retention.log` and 90 days, or forever without `retention.log`), and then can no longer tell a resend from a new transaction by its id alone.

Every transaction therefore carries a `base`: the `syncId` the client had when it first tried to send it. A client sends nothing before its first bootstrap, so the base is always set on the wire; it is stored with the transaction before it goes out, and when the server answers that request with `reset` (applying nothing) the client forgets the base again, so the next attempt counts as the first. The server applies a transaction at or after its base. Whenever it deletes ids, it moves its horizon past the highest head at which a deleted id was applied. A transaction whose id the server doesn't keep and whose base is below the horizon (or absent) may have been applied before: the server refuses it with `Stale`, without applying it.

So each transaction is applied at most once. A client that resends within `retention.transactions` of the server applying it gets it confirmed. A transaction is refused as `Stale` only when the server no longer keeps its id and the client first tried to send it before the oldest id the server keeps: in practice, a write the client kept trying to send, unconfirmed, for longer than `retention.transactions` (attempts while offline count). It is rejected like any other transaction (its optimistic changes are undone and the rejection is reported), never dropped silently.

## Sessions

Each request runs as one session: the viewer, its claims, whether it is read-only, and the tenant. A **claim** grants a global routing group `claim:<name>|*`; a session's groups are the groups its viewer's rules give it plus the groups of its claims, computed again on every request. Rows a claim lets the session read carry the claim's group.

A **sync token** (`GET /token`) is an HS256 JWT with audience `clientdb-sync` carrying the whole session: `sub` (the viewer id, absent for anonymous sessions), `tenant`, `claims`, `readOnly`, `load`, `forceSync`, `iat` and `exp`. A server that shares the token secret serves it without asking the app who is signed in.

A live WebSocket checks its session again while it is open:

- Opened with a sync token: the client sends `{ t: "token", token }` with a new token before the current one expires; the server takes the new token's session. When the token expires without a renewal, the server closes the socket.
- Opened otherwise (a cookie, or a token the app verifies): the server asks the app for the session again with the upgrade request, once per token lifetime (default 5 minutes).

When the session no longer allows the socket's load mode, the server refuses it (`NotAllowed`, close code 4403). When the claims or the read-only flag changed, the server sends `{ t: "session", viewer, claims, readOnly }`, then a `packet` with the group delta: lost groups as `groups` removals (the client evicts what it can no longer reach), granted groups with their rows and cascade. When the session ended, belongs to another viewer, or its token expired, the server sends `{ t: "error", code: "Unauthorized" }` and closes the socket with code 4401; the client reconnects with fresh credentials.

## Rejections

A rejected transaction comes back in `rejected` as `{ clientTransactionId, code, message }`. Its optimistic changes are undone on the client.

| Code | Meaning |
|---|---|
| `Forbidden` | A rule refused a write. The message names the rule branches that failed; for an update, also the fields it refused (`team.update name (admin: no)`, or `(not in any update group)`). |
| `AccessLost` | The client lost the rows the transaction wrote before it was confirmed. |
| `Conflict` | A created row already exists (checked after the create's rules and validation, so only a viewer allowed to create that row learns its id is taken, the same way whether or not they read the row holding it), or rows still reference a row being deleted through a `restrict` relation. |
| `Validation` | Malformed operations, unknown fields, values of the wrong type, generated fields. |
| `SchemaOutdated` | The transaction was written against another schema version. |
| `NotFound` | The row an update, archive, unarchive or delete names doesn't exist, or the viewer can't read it: both are refused with the same code and message (`<model> <id> not found`), before any rule or field check, so a rejection never tells a hidden row from a missing one. Rows the transaction itself wrote count as readable. |
| `ReadOnly` | The session is read-only (`readOnly` route option, a read-only session, or anonymous): its transactions are refused before anything is read or written, on `/push`, `/pull` and the WebSocket alike. |
| `Stale` | The server may have applied the transaction already and no longer keeps its id (see [Resent transactions](#resent-transactions)); it is not applied again. |

## Semantics the client relies on

- `syncId` values increase in commit order, and log entries are gap-free.
- **At most once:** each transaction is applied at most once per `(clientId, clientTransactionId)`. Resends are confirmed without effect while the server keeps the id, and refused as `Stale` after it pruned the id if they may have been applied (see [Resent transactions](#resent-transactions)).
- A client's own transactions come back in `confirmed` or `rejected`, in the packet that contains (or follows) their effects. The `pending` list in a pull lets the server confirm transactions it already applied.
- **Upserts always carry the full row** as the viewer may read it. `groups` lists the viewer-visible routing groups of the row; `fieldGroups` the restricted fields the viewer reads, with their groups.
- **Restricted fields follow access.** A row may arrive again with the same revision when the viewer gains a group that reveals a restricted field (with the newly granted groups' rows); the client replaces the row's values and `fieldGroups`. When a `groups` action removes every group through which the viewer reads a restricted field, the client hides the field and keeps the row. Changes of a field rule's outcome that depend on row data arrive as ordinary upserts with a new revision.
- **Writes to restricted fields:** an update that changes a restricted field the viewer can't read is refused (`Forbidden`, `<model>.update <field> (the viewer can't read it)`), even when an update group lists the field. Creates may set restricted fields.
- **Deletes:** `delete` with `moved: true` means the row left the viewer's groups. Without `moved`, the row was deleted on the server, and its cascading children are deleted with it.
- `groups` actions change the session's memberships; the rows of newly granted groups follow in the same response or packet, with their eager-relation cascade, and `covered` (on the packet, or the first `actions` line of a pull) lists the cascade's load keys. Which rows depends on the client's load mode: the eager models' for `"schema"`, every model's for `"all"`, none for `"lazy"` (it loads what it reads again, below).
- After a `groups` action that adds or removes groups, the client treats what it learned under the old groups as unverified: lazy loads read as incomplete and load again, and answered server queries read as partial and are asked again.
- `invalidate` asks the client to re-fetch a model through `/partial` without `field`.

## Load keys and eager-relation cascades

A **load key** `{ model, field, key }` names every row of `model` with `field = key` the viewer may read; `field: null` (and `key: null`) names the whole model. A model's load keys are `id`, its unique fields and its foreign keys (`loadKeys` in the schema).

Whenever a load delivers a row (a requested load in `/partial`, a whole-model load, or an eager row of a bootstrap), the server also delivers the row's children through `eager: true` relations, in the same response, and theirs in turn:

- The cascade goes down only, from a parent to its children through eager relations.
- The rows a cascaded child points at through its other relations come along as single rows, without a cascade of their own.
- It stops at a model already on its path (a cycle), and at a bootstrap's eager models (already sent whole).
- It delivers at most `cascadeRowLimit` rows per response (default 5,000; the requested rows don't count).
- Read rules apply to every row, as for any load.

`covered` (the `covered` field of a `LoadResult`, or a bootstrap's `covered` message) lists the load keys whose rows the response holds completely: each requested load, `(child model, fk, parent id)` for each parent whose eager children all came, and `(model, "id", id)` for each single row a child points at. When the row limit cuts a cascade, the parents it cut through are left out; a client loads them when they are read.

## What a client keeps

A client holds the rows of eager models wholly, and of lazy models only the ones it loaded. An `upsert` for a row of a lazy model the client doesn't hold is kept only when a complete load matches it: its model loaded whole, or a load key in `covered` (or requested) with that value. Otherwise the client ignores it, so live updates don't pull unrequested rows onto the device. Rows it holds keep updating, and deletes always apply. A client created with `load: "lazy"` treats every model as lazy, and one created with `load: "all"` every model as eager.

## Load modes

A client says how much it downloads up front, and the session says the most it may: both are a `LoadMode`, ordered `"lazy"` < `"schema"` < `"all"`.

| Mode | Bootstrap | Newly granted groups bring | Whole-model loads (`/partial` without `field`) |
|---|---|---|---|
| `"lazy"` | `meta` and `end` only | no rows | refused for a `"lazy"` session |
| `"schema"` (default) | the eager models | the eager models' rows | allowed |
| `"all"` | every synced model | every model's rows | allowed |

The client sends its mode on every request that depends on it: `GET /bootstrap?load=`, the `load` of a pull and of the WebSocket `hello` (absent: `"schema"`). The server checks it against the session on every request (and on a socket's session checks) and refuses a mode beyond the session's with `NotAllowed` (`permission: "load"`). A `"lazy"` session also may not load a model whole. So a session the server answers with `load: "lazy"` (staff over every customer, say) can never download whole models, whatever its client asks for.

## Force sync

`POST /force-sync { model, ids }` (1 to 100 ids of one synced model) repairs rows a backend wrote without the server noticing: a table without capture triggers, a write that bypassed them, a restore. It needs a session with `forceSync` (else `NotAllowed`, `permission: "forceSync"`). Calls of one viewer run one at a time.

1. The server reads the requested rows and, down `eager: true` relations, their children from the database: in the table, and among the rows as last synced, so rows inserted and deleted behind its back are both found (at most `cascadeRowLimit` children).
2. Every row whose table row differs from its synced copy is recorded as a change, as the capture triggers would have; every checked row is routed again, and the groups of the viewers whose membership it defines computed again. The changes go to the log, so every client that can see them receives them. Engine-owned tables keep no synced copy: their rows are all sent again with a new revision.
3. The answer is a `LoadResult` of `(model, "id", id)` for each requested id, as the viewer reads the rows after the repair (with their eager-relation cascade), plus `repaired`, the rows in it whose data or routing was out of date, and `missing`, the requested ids it doesn't hold. A hidden row and a missing row get the same answer.

The client applies the answer like any load (marking each requested id covered, so rows it holds that are missing now are dropped), then pulls, so changes the repair made to rows outside the answer arrive too.

A client tracking its loads for eviction (`eviction: { maxRows }`) may drop the rows of loads it used longest ago, with their coverage; it reads those collections as incomplete and loads them again. The server keeps no state about what a client holds, so nothing changes on the wire.

## Server queries

`POST /query` answers one page of rows matching a predicate, ordered:

```json
{ "model": "customer", "where": [{ "field": "email", "op": "endsWith", "value": "@acme.com", "mode": "insensitive" }], "orderBy": ["name", "asc"], "limit": 50, "after": null }
```

- `where` is a list of clauses that must all hold. A clause is a condition, or alternatives `{ "or": [[…], […]] }`: lists of conditions of which at least one holds entirely (`"or": []` holds for no row, an empty list for every row; no alternatives inside alternatives). The model's `query.fields` apply to every condition, inside alternatives too. Operators: `is` (null: the field is null), `in` (a list; null in it matches null), `gt`, `gte`, `lt`, `lte` (numbers, timestamps, decimals and text; null never matches), and on text fields (`id`, `string`, `uuid`, `enum`) `contains`, `startsWith`, `endsWith`, matched literally (`%` and `_` are ordinary characters). `mode: "insensitive"` (text operators only) compares both sides lowercased. Booleans take `is` and `in`; JSON fields take nothing. The semantics are those of the client's evaluator (`replica.md` §9), which the server's SQL agrees with: text compares by code point, decimals by number.
- `orderBy` is `[field, "asc" | "desc"]` or null. Rows are ordered by the field, nulls first ascending (last descending), then by `id` ascending; without `orderBy`, by `id`.
- `limit` is the page size, at most the model's `query.maxLimit`.
- `after` is the `cursor` of the previous page, or null for the first page.

The model's rules decide what may be asked: `defineModelRules(schema, model, { query: { fields: { email: ["is", "endsWith"] }, maxLimit: 100 } })` lists the fields `where` may filter on, each with its operators. A model without `query`, a field or operator not listed, or a `limit` over `maxLimit` is refused. Any field but JSON and restricted fields may order; restricted fields can't be listed in `fields` either (`Forbidden`). Results are limited to rows the viewer may read, as for any load, with restricted fields hidden as for any delivery.

The answer is a `LoadResult` plus `ids` (the page's rows in order) and `cursor` (`{ value, id }`: the order field's value and the id of the page's last row while more rows match, else null). Its `actions` hold the page's rows and their eager-relation cascade; `covered` holds `(model, "id", id)` for each row of the page and the cascade's load keys. The client applies it like any load: the rows become ordinary rows, merged with the matching rows it already holds, and the query's result is cut at `cursor` so rows the server hasn't sent yet never show between pages.
