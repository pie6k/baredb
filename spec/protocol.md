# Wire protocol v4

JSON everywhere; streams are NDJSON (one JSON value per line). Message shapes are in `protocol.schema.json`, and the server's output is validated against it in tests. Version: `PROTOCOL_VERSION = 4`, named by every HTTP request in the `ClientDB-Protocol` header and by the WebSocket `hello`. HTTP and the WebSocket are one design: the same names, the same error shape, and close codes that mirror HTTP statuses (see [Requests and errors](#requests-and-errors)).

The design behind it (local routing, tokens, the access plan, revalidation) is `docs/sync-architecture.md`; the client state machine that consumes it is `replica.md`.

## Requests and errors

**Headers.** An HTTP request describes the client in headers named after the fields of the WebSocket `hello`, `ClientDB-` and the field in kebab case; request bodies carry only what the request asks:

| Header | `hello` field | Sent on | Without it |
|---|---|---|---|
| `ClientDB-Protocol: 4` | `protocol` | every request | 409 `ProtocolMismatch` |
| `ClientDB-Schema` | `schema` | every request but `/token` and `/schema` | 400 `BadRequest`; an id the server doesn't know: 412 `SchemaUnknown` (see [Schema ids](#schema-ids)) |
| `ClientDB-Client-Id` | `clientId` | every request but `/token` and `/schema` | 400 `BadRequest` |
| `ClientDB-Plan-Hash` | `planHash` | once the client has an access plan | the answer carries the plan |

A cross-origin preflight must allow these headers with `Authorization` and `Content-Type`.

**Errors.** Every refusal has one shape, `{ "type": "error", "code", "message" }` (and `permission` for `NotAllowed`): the body of an HTTP error, a line of a stream, and the message a WebSocket sends before it closes. A refused WebSocket upgrade answers with the same body. The code decides the HTTP status and the close code, 4000 + the status:

| Code | HTTP | Close | Meaning | Client |
|---|---|---|---|---|
| `BadRequest` | 400 (413 body too large, 415 not JSON) | none: the socket stays open | malformed request or message, or over a [limit](#limits) | reports it |
| `Unauthorized` | 401 | 4401 | no signed-in session, or it ended | reconnects with fresh credentials |
| `Forbidden` | 403 | none | a read the rules refuse (a server query outside the model's `query` rules), or an origin not allowed | reports it |
| `NotAllowed` | 403 | 4403 | the session may not do this (`permission`: `load` or `forceSync`) | stops |
| `NotFound` | 404 | none | no such endpoint (or method) | reports it |
| `ProtocolMismatch` | 409 | 4409 | the server speaks another protocol version | stops; the app must reload |
| `SchemaUnknown` | 412 | 4412 | the server has no manifest for the client's schema id | registers it, then retries |
| `Internal` | 500 | 1011 | the server failed (the message is generic in production) | retries with backoff |
| `Unavailable` | 503 | 1011 | a transient database failure | retries with backoff |
| `NotMigrated` | 503 | none: the upgrade is refused | the database schema isn't set up | retries with backoff |

`Validation` is a [rejection](#rejections) code only: a transaction's operations don't fit the schema.

**Close codes.** A client decides by the close code alone; the `error` before it adds detail. Besides the error codes above: 1001 (the server is going away: reconnect), 1011 (server error: reconnect with backoff), 4205 (after `revalidate` or `reset`: start over as the message says, then reconnect) and 4300 (the client's requests resolve another session than the socket's: reconnect).

**Versions and unknowns.** There is no compatibility shim: a client that speaks another version gets one `ProtocolMismatch` and reloads. Within a version:

- an unknown field in any message is ignored;
- an action of an unknown `type` is dropped, and the client revalidates everything it holds (so it never keeps rows that action changed);
- a message of an unknown `type`, or an error of an unknown `code`, means the peer speaks another version: a client stops as outdated (`ProtocolMismatch`), and a server answers an unknown client message with a `ProtocolMismatch` error and closes the socket with 4409.

### Limits

`meta` and the WebSocket `hello` carry the server's `limits`: `loads`, the most load keys one `POST /partial` takes (1,000); `forceSyncIds`, the most ids one `POST /force-sync` takes (100); and `bodyBytes`, the largest request body and WebSocket message (16 MiB by default, the server's `bodyLimit`). Clients split larger requests by them and merge the answers; a request over a limit is refused with `BadRequest`.

## Encoding

- **Rows down** (server → client) are arrays in schema field order (`clientdb.schema.json`, `id` first): `upsert.row`. Bootstrap rows are wire rows `[...fields, stamp]`, followed by the names of the row's hidden restricted fields when it has any.
- **Stamps.** Every server copy of a row carries a stamp: the log position of the action that carried it (`upsert.stamp`, `delete.stamp`), or the head a read answered it at (bootstrap rows, `LoadResult.stamp`). A client keeps the newest copy by stamp and tombstones removals by stamp, so an older copy never overwrites a newer one whatever order they arrive in.
- **Restricted fields** (`restricted: true` in the schema) reach only the viewers their field rule allows. An upsert names the restricted fields the viewer can't read in `hidden` (their slots are null); a client stores them as undefined, not as the value null.
- **Operations up** (client → server) are keyed by field name. The server validates every name, and a client built against another schema version can't silently write the wrong column.
- Timestamps are epoch milliseconds; decimals are strings (`"49.00"`); JSON fields carry any JSON value.
- **Generated fields** (`generated: true` in the schema) are filled in by the database. A client's `create` carries them as null and its `update` never names them; the server refuses either otherwise (a `Validation` rejection). The upsert of the created row carries the generated values.

## Access: tokens and the access plan

A session reads a row when one of the row's read **terms** holds. The server compiles every read rule and restricted-field rule into an **access plan** (`AccessPlan`: per model, terms of atoms; `plan.hash` names it) and sends it to clients, which evaluate it over the rows they hold:

- A viewer holds **tokens** (`kind|value`): `public|*` (every session), `authenticated|*` (signed in), `user|<id>` (its own id), `claim:<name>|*` (each yes-or-no claim), `claim:<name>|<value>` (each claim holding a value), and viewer-side kinds the server computes from data (memberships, `defineRule` groups, explicit groups), anchored at a row id or `*`.
- Atoms: `token` (the row's column names the token `kind|row[column]`, e.g. `user|<ownerId>`, or `claim:currentTeam|<teamId>` for a rule comparing the column with a claim), `id` (`kind|row.id`, granted viewer-side), `fkToken` (`kind|row[column]`, granted viewer-side through the row's foreign key), `global`, `claim`, `public`, `authenticated`; `deny` (the viewer must not hold the token); `local` (a condition on the row's columns, possibly comparing with the viewer's id); `edge` (`$.canRead(row.relation)`: the parent is readable); `parent` (a condition on the parent's columns).
- Visibility is the least fixpoint of the terms: rows passing a term without edges are roots; rows passing through edges must be reachable from a root (`replica.md` §7.3).

The server routes each logged action to the connections whose tokens can read it (its old and new routing values, and its parents' readers for edge terms), and decides per recipient from the action's own state. The client evaluates edges itself, as a cascade over what it holds: when a parent goes, its dependents go with it.

## Endpoints (base URL `…/sync`)

| Request | Response |
|---|---|
| `GET /bootstrap[?models=a,b][?load=lazy\|all]` | NDJSON: `meta` (with `tokens`, `planHash`, `limits`, and `plan` unless `ClientDB-Plan-Hash` names it); then per eager model, `rows`* and `done`; then the eager-relation cascade under those rows (`rows`* per model, without `done`) and one `covered` with its load keys; then `end`. With `models`, only those models are sent (a client refetching models whose hash changed), without a cascade. With `load=lazy`, only `meta` and `end`. With `load=all`, every model the session reads, each as an eager model is sent (see [Load modes](#load-modes)). |
| `POST /pull`, body `PullRequest` | NDJSON: `meta` (without `tokens`: changes to the client's `knownTokens` arrive as `tokens` actions); `actions`* (the log range from `sinceSyncId`, compacted to the latest action per row, filtered by the client's [interest](#interest) when it has one); `replay`* (one per requested replay); `end` with `syncId`, `confirmed`, `rejected`. Or a single `revalidate` or `reset` line (see [Starting over](#starting-over)), or `interestUnknown` (see [Interest](#interest)); its pushed `transactions` are then not applied. Otherwise pushed `transactions` are applied before pulling. |
| `POST /partial`, body `{ loads: [{ model, field, key }] }` | `LoadResult` JSON `{ actions, covered, stamp, tokens, planHash, plan? }`: `upsert` actions for the readable rows of each `(model, field = key)` (or the whole model with `field: null`), the eager-relation cascade under them, and every row they need to be readable (see [Required parents](#required-parents)), rows deduplicated; `covered` lists the load keys it delivered completely. `field` must be one of the model's `loadKeys`. At most `limits.loads` loads (a client's reads in one tick); clients split larger batches. |
| `POST /revalidate`, body `RevalidateRequest` | `RevalidateResult` JSON: every item read again at one position (see [Revalidation](#revalidation)). |
| `POST /force-sync`, body `ForceSyncRequest` | `ForceSyncResult` JSON `{ actions, covered, stamp, tokens, planHash, plan?, missing }` (see [Force sync](#force-sync)). |
| `POST /query`, body `QueryRequest` | `QueryResult` JSON `{ actions, covered, stamp, tokens, planHash, plan?, ids, cursor }`: one page of a server query (see below). Outside the model's query rules: 403 `Forbidden`; malformed or over `maxLimit`: 400 `BadRequest`. |
| `WS /live` | client sends `hello` (`protocol`, `schema`, `clientId`, `planHash`, and where its stream resumes: `sinceSyncId`, `knownTokens`, `clientIds`, `load`, `interest`), then `transactions`, `token` to renew a sync token, `sync` barriers and `interest`; server sends `hello` (the verified session and `limits`) first, then `packet`, `replay`, `session`, `synced` and `error`; or, after its `hello`, `revalidate` or `reset` and closes the socket with 4205 (see [Starting over](#starting-over)) |
| `GET /token` | `{ token, expiresAt }`: a short-lived sync token carrying the verified session (servers with `tokens`) |
| `POST /schema`, `{ models }` | `{ schema }`: records the manifest of a schema id the server answered `SchemaUnknown` (see [Schema ids](#schema-ids)) |

A request the session may not make (a load mode beyond the session's, or a force sync without the permission) is answered 403 `{ type: "error", code: "NotAllowed", permission: "load" | "forceSync", message }`; on a WebSocket, the server sends that `error` and closes the socket with code 4403. The client stops instead of retrying.

Writes go up in a pull's `transactions` (or on the socket); there is no separate push endpoint.

With inline sequencing (the default for HTTP servers), bootstraps, pulls, loads, revalidations and queries first drain the captured changes into the log, so a server without a background drainer still answers from current data.

### Answers and the stream

Every read (`LoadResult`, `RevalidateResult`, `QueryResult`, `ForceSyncResult`) carries `stamp`, the log head it read at, the viewer's `tokens` at the read, the `planHash` it was computed under, and the plan itself unless the request's `ClientDB-Plan-Hash` names it. A client applies an answer only once its stream reached `stamp` (it asks with a barrier or a pull), so the answer and the stream agree on every row: older copies lose by stamp, and nothing the stream delivered before `stamp` is undone. An answer read before the viewer's tokens last changed, under a plan the client moved away from, or before its last full revalidation is asked again.

### Sync barriers

A client that must observe everything the server committed before some moment (`$sync()`, the sync after `$action`, an answer waiting for its stamp) asks with a request that **starts after that moment**: a pull over HTTP, or on a live socket a barrier, `{ type: "sync", id }` with an id of its choosing. The server answers `{ type: "synced", id, syncId }` once:

1. the transactions the socket sent before the barrier are applied (their confirmations or rejections are sent first);
2. pending changes are drained, as for an HTTP request with inline sequencing;
3. every log entry up to the head at that point is delivered on this socket, or skipped because it isn't for it.

`syncId` is the stream position the socket reached, past entries that weren't for it; the client moves its position there. When the socket closes before `synced`, the client pulls over HTTP instead.

**Auth:** HTTP requests send `Authorization: Bearer <token>` with the [client headers](#requests-and-errors). Browsers send `?token=` on the WebSocket because they can't set WebSocket headers; native clients send the header there too. The server reads `?token=` on WebSocket upgrades only, never on plain HTTP requests. POST bodies are `Content-Type: application/json`; others are refused with 415 `BadRequest`. Cookies work for same-origin HTTP and same-origin WebSockets; a WebSocket from another origin needs a sync token or an origin that `cors` allows (403 otherwise). The server derives the session from these credentials only, and reports it back in every `meta` (and in the WebSocket `hello`) as three fields:

- `viewer`: `{ model, id }` for a row of the viewer model, or `null` for anonymous sessions.
- `claims`: the session's claims by name, as the app's session callback set them: `true` for a yes-or-no claim, or the claim's value (`{ "staff": true, "currentTeam": "t1" }`). Unset claims are absent.
- `readOnly`: the server refuses the session's writes. Anonymous sessions are always read-only.

Two more facts about the session stay on the server: the most it may load at once (`load`, see [Load modes](#load-modes)) and whether it may force sync rows (`forceSync`).

Clients never send their viewer; stored local data belongs to the viewer it was stored for, and a client that sees another viewer deletes it. A client refuses writes locally while its session is read-only.

### Starting over

A `syncId` is an opaque log position: the entry's sequence number and a random nonce the server drew for that entry (`"42-k3J9xq0a"`), or `"0"` before the first entry. Clients store it and send it back unchanged. The server catches a client up from its `sinceSyncId` through the log. When it can't, it answers a pull with a single line, and a socket's `hello` with one message before closing the socket with 4205:

- **`revalidate`**: `sinceSyncId` is older than the oldest log entry the server keeps (`retention.log` pruned the entries in between; pruning keeps the entry just before the oldest one it must keep, so its nonce can be checked). The client revalidates everything it holds (a full revalidation, `replica.md` §7.4) and resumes the stream from the answer's `syncId`. Nothing is downloaded afresh; items whose rows are unchanged come back `same`.
- **`reset`**: the server never issued `sinceSyncId`: it is ahead of the log's head, or the log holds another entry at that number (the database was restored from a backup). The client bootstraps again, replaces the server state of the models it bootstrapped whatever their stamps (a restored server's stamps may be lower than the client's), revalidates the lazy ones, then pulls or reconnects from the new `syncId`.

The server applies nothing a refused request or socket sent. The client's unsent and unconfirmed transactions stay in the outbox and are sent again from the new position (see [Resent transactions](#resent-transactions)).

### Server failures

A database failure that says nothing about the request (a lost connection, a shutdown, a timeout, contention that outlasted the server's retries) never becomes a rejection. HTTP requests are answered 503 `{ type: "error", code: "Unavailable", message }` (a pull reads its first line before answering, so a transaction it carries that can't reach the database is answered 503 too; a stream that already started fails instead); a live socket is closed with code 1011. A socket is also closed with 1011 when delivering a log entry to it fails, so it never skips one. The client keeps its transactions and retries: it pulls again, or reconnects from the last `syncId` it received and sends its unconfirmed transactions again (see [Resent transactions](#resent-transactions)).

### Resent transactions

A client sends each transaction until it is confirmed or rejected, so the server can receive it again after applying it (the answer was lost). The server keeps the id of every transaction it applied, `(clientId, clientTransactionId)`, and confirms a resend without applying it again. It deletes those ids after `retention.transactions` (at least `retention.log`; default the longer of `retention.log` and 90 days, or forever without `retention.log`), and then can no longer tell a resend from a new transaction by its id alone.

Every transaction therefore carries a `baseSyncId`: the `syncId` the client had when it first tried to send it. A client sends nothing before its first bootstrap, so `baseSyncId` is always set on the wire; it is stored with the transaction before it goes out, and when the server answers that request with `reset` or `revalidate` (applying nothing) the client forgets the base again, so the next attempt counts as the first. The server applies a transaction at or after its base. Whenever it deletes ids, it moves its horizon past the highest head at which a deleted id was applied. A transaction whose id the server doesn't keep and whose base is below the horizon (or absent) may have been applied before: the server refuses it with `Stale`, without applying it.

So each transaction is applied at most once. A client that resends within `retention.transactions` of the server applying it gets it confirmed. A transaction is refused as `Stale` only when the server no longer keeps its id and the client first tried to send it before the oldest id the server keeps: in practice, a write the client kept trying to send, unconfirmed, for longer than `retention.transactions` (attempts while offline count). It is rejected like any other transaction (its optimistic changes are undone and the rejection is reported), never dropped silently.

## Sessions

Each request runs as one session: the viewer, its claims, whether it is read-only, and the tenant. The session's tokens are the session tokens (`public|*`, `authenticated|*`, `user|<id>`, `claim:<name>|*` per yes-or-no claim, `claim:<name>|<value>` per claim holding a value) plus the viewer-side tokens the server computes from data, kept in `clientdb.viewer_tokens` and updated when the rows that define them change. A viewer-side token whose membership row was compared with a claim (`membership.teamId.is($.claim(currentTeamClaim))`) is stored with the claim tokens it needs, and a session holds it only while it holds them.

A **sync token** (`GET /token`) is an HS256 JWT with audience `clientdb-sync` carrying the whole session: `sub` (the viewer id, absent for anonymous sessions), `tenant`, `claims` (as in `meta`), `readOnly`, `load`, `forceSync`, `iat` and `exp`. A server that shares the token secret serves it without asking the app who is signed in.

A live WebSocket checks its session again while it is open:

- Opened with a sync token: the client sends `{ type: "token", token }` with a new token before the current one expires; the server takes the new token's session. When the token expires without a renewal, the server closes the socket.
- Opened otherwise (a cookie, or a token the app verifies): the server asks the app for the session again with the upgrade request, once per token lifetime (default 5 minutes).

When the session no longer allows the socket's load mode, the server refuses it (`NotAllowed`, close code 4403). When the claims or the read-only flag changed, the server sends `{ type: "session", viewer, claims, readOnly }`, then a `packet` at the socket's position with a `tokens` action for the claim tokens gained and lost, with the viewer-side tokens that depend on them. When the session ended, belongs to another viewer, or its token expired, the server sends `{ type: "error", code: "Unauthorized", message }` and closes the socket with code 4401; the client reconnects with fresh credentials.

The socket keeps the credentials it opened with (a cookie, a token in its URL), while the client's requests carry its current ones. Every request names the client (`ClientDB-Client-Id`): when a request's session differs from the open socket's of that client (viewer, tenant, claims or read-only flag), the server routes nothing more to the socket and closes it with code 4300; the client reconnects, and the server resolves the socket's session from the current credentials. A client also reconnects its socket itself when an answer no newer than its stream names other tokens than the stream gave it (the socket may be served by another instance); at most once every 10 seconds.

## Rejections

A rejected transaction comes back in `rejected` as `{ clientTransactionId, code, message }`. Its optimistic changes are undone on the client.

| Code | Meaning |
|---|---|
| `Forbidden` | A rule refused a write. The message names the rule branches that failed; for an update, also the fields it refused (`team.update name (admin: no)`, or `(not in any update group)`). |
| `AccessLost` | The client lost the rows the transaction wrote before it was confirmed. |
| `Conflict` | A created row already exists (checked after the create's rules and validation, so only a viewer allowed to create that row learns its id is taken, the same way whether or not they read the row holding it), or rows still reference a row being deleted through a `restrict` relation. |
| `Validation` | Malformed operations, unknown fields, values of the wrong type, generated fields. |
| `SchemaOutdated` | The transaction writes a model the client's schema doesn't share with the server (its hash differs, or the server has no such model). Reload. |
| `NotFound` | The row an update, archive, unarchive or delete names doesn't exist, or the viewer can't read it: both are refused with the same code and message (`<model> <id> not found`), before any rule or field check, so a rejection never tells a hidden row from a missing one. Rows the transaction itself wrote count as readable. |
| `ReadOnly` | The session is read-only (`readOnly` route option, a read-only session, or anonymous): its transactions are refused before anything is read or written, on `/pull` and the WebSocket alike. |
| `Stale` | The server may have applied the transaction already and no longer keeps its id (see [Resent transactions](#resent-transactions)); it is not applied again. |

## Semantics the client relies on

- `syncId` values increase in commit order, and log entries are gap-free.
- **At most once:** each transaction is applied at most once per `(clientId, clientTransactionId)`. Resends are confirmed without effect while the server keeps the id, and refused as `Stale` after it pruned the id if they may have been applied (see [Resent transactions](#resent-transactions)).
- A client's own transactions come back in `confirmed` or `rejected`, in the packet that contains (or follows) their effects. The `pending` list in a pull lets the server confirm transactions it already applied.
- **Upserts always carry the full row** as the viewer may read it, with `hidden` naming the restricted fields it can't read. A row whose readability changed arrives as an upsert (now readable) or a `delete` (gone for this viewer: deleted, or out of its reach) at the action's stamp.
- **Restricted fields follow access.** When the viewer gains access to a field, the row arrives again with it; when it loses access, the client hides the field when it evaluates the plan, and keeps the row.
- **Writes to restricted fields:** an update that changes a restricted field the viewer can't read is refused (`Forbidden`, `<model>.update <field> (the viewer can't read it)`), even when an update group lists the field. Creates may set restricted fields.
- **`tokens(add, remove)`** changes the viewer's tokens. The client drops what a lost token granted (evaluating the plan) and revalidates what a gained one may grant. The action's position is the packet's `syncId`; in a pull, whose `actions` lines carry none, the client takes the pull's `end` position, and counts every answer as stale until then.
- **`invalidate(models, lazyOnly?)`** says rows of those models changed in bulk (a migration, a bulk update over the queue's bulk threshold, a `TRUNCATE`), or with `lazyOnly` that they may have become readable or unreadable through a parent: the client revalidates what it holds of them.
- **`plan(hash)`** says the access plan changed (the packet carries it when the client doesn't have it). The client stops applying the stream, revalidates everything under the new plan, then resumes.

## Interest

A lazy client (`load: "lazy"`, or any lazy model) holds only the rows it loaded, so it asks the stream for changes of those only. Its **interest** is a list of addresses:

- `model:id`: a row it holds or created;
- `model.field=value`: a collection it loaded (a load key), and for a collection under a parent, also the parent row `parent:value`;
- `model:*`: a model it holds whole.

Each logged row action carries the addresses it touches: its row (`model:id`), its model (`model:*`), the collections it enters or leaves (`model.field=value` for its old and new load-key values) and the parent rows it points at (`parent:value`). The server sends a lazy client a row action its tokens can read only when its interest intersects the action's addresses, and adds the row of each upsert it sends to the interest. `tokens`, `plan`, confirmations and `invalidate` (to sessions holding one of its tokens) are never filtered by interest. A client without interest receives every action its tokens can read.

- **WebSocket:** the `hello` carries the whole interest; `{ type: "interest", add }` adds addresses as the client loads rows.
- **Pull:** the first pull of a client sends the whole set in `interest`, with `interestHash`: the address count, then the sums mod 2^32 of two FNV-1a hashes (offset bases `0x811c9dc5` and `0x050c5d1f`, prime `0x01000193`) of each address's UTF-16 code units, in hex (`"12.0a1b2c3d4e5f6071"`), so the hash doesn't depend on order. Later pulls send only `interestHash` when the set is unchanged, or `interestChange: { baseHash, add, remove }` against the hash of the last set the server answered. The server keeps recent sets per client (a bounded LRU per process); a pull naming a set it doesn't have, or whose change doesn't produce `interestHash`, is answered with a single `interestUnknown` line before anything is applied, and the client sends the whole set.
- **Replays:** an answer read at a stamp behind the stream misses what its rows received in between (the stream filtered it out). The client asks for a **replay**, `{ id, addresses, sinceStamp, tokens }`: in a pull's `replays`, or on the socket as `{ type: "interest", add, replay }`. The server walks the log from `sinceStamp` with those tokens and addresses and answers `{ type: "replay", id, stamp, actions }`, read through the stream position `stamp` (`actions: null` when the log was pruned past `sinceStamp`: the client revalidates).

## Revalidation

`POST /revalidate` reads rows again at one position. Items:

- `{ key: LoadKey }`: the rows of a load key (`field: null`: a whole model);
- `{ ids: { model, ids } }`: rows by id;
- `{ token, models, heldBefore? }`: among the rows of `models`, what `token` grants beyond what the client held: rows (and restricted fields) the viewer reads now and couldn't with the tokens the client held before (`heldBefore`) that the viewer still has; without `heldBefore`, every row `token` grants;
- `{ subtree: { model, id }, models }`: among the rows of `models`, those below the row through foreign keys.

`digests`, by item index, are the client's digests of the server-confirmed rows it holds in that item: the XOR of a 64-bit FNV-1a hash per row of `model`, NUL, `id`, NUL and the row's canonical encoding (field values in schema order as a JSON array, object keys sorted, each hidden restricted field written as `~`). The server computes the same over its answer and answers `{ same: true }` when they match; otherwise `{ actions }`: the item's rows and every row they need to be readable. `spec/hashes.json` lists rows with their encodings and digests, and interest sets with their hashes; an implementation computes the same.

The answer (`RevalidateResult`) has `stamp`, `syncId` (the position at `stamp`, where a client that revalidated everything resumes), the viewer's `tokens` computed again before reading, `planHash` (and `plan` unless `ClientDB-Plan-Hash` names it), the `items` in request order, and `covered`: load keys the answers' eager-relation cascades delivered completely. A client removes held rows of a key item the answer doesn't return, and requested ids it doesn't return.

## Required parents

A row's read rule may depend on a parent (`$.canRead(row.issue)`), and a client evaluates edges over what it holds. So every answer ships the parents its rows need to be readable on the client, recursively; a client that holds a row whose parent it doesn't hold reads that parent by id before it decides. A required relation (not nullable) whose target the rules don't prove readable wherever the row is gets a startup warning from the server; mark it `.mayBeUnreadable()` to type it optional on clients.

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

A client holds the rows of eager models wholly, and of lazy models only the ones it loaded. An `upsert` for a row of a lazy model the client doesn't hold is kept only when a complete load matches it: its model loaded whole, a load key in `covered` with that value, or the parent row of a covered collection. Otherwise the client ignores it. Rows it holds keep updating, and deletes always apply. A client created with `load: "lazy"` treats every model as lazy, and one created with `load: "all"` every model as eager.

## Load modes

A client says how much it downloads up front, and the session says the most it may: both are a `LoadMode`, ordered `"lazy"` < `"schema"` < `"all"`.

| Mode | Bootstrap | Whole-model loads (`/partial` with `field: null`) |
|---|---|---|
| `"lazy"` | `meta` and `end` only | refused for a `"lazy"` session |
| `"schema"` (default) | the eager models | allowed |
| `"all"` | every synced model | allowed |

The client sends its mode on every request that depends on it: `GET /bootstrap?load=`, the `load` of a pull and of the WebSocket `hello` (absent: `"schema"`). The server checks it against the session on every request (and on a socket's session checks) and refuses a mode beyond the session's with `NotAllowed` (`permission: "load"`). A `"lazy"` session also may not load a model whole. So a session the server answers with `load: "lazy"` (staff over every customer, say) can never download whole models, whatever its client asks for.

## Force sync

`POST /force-sync { model, ids }` (1 to `limits.forceSyncIds` ids of one synced model) reads rows again from the database for the caller, for when the client suspects its copy (a support tool, a debugging session). It needs a session with `forceSync` (else `NotAllowed`, `permission: "forceSync"`). The answer is a `LoadResult` of the requested rows and their eager-relation cascade as the viewer reads them now, plus `missing`: the requested ids it doesn't return (a hidden row and a missing row get the same answer). The client applies it as a revalidation of those rows: requested ids it doesn't return are removed.

Writes that bypass the capture triggers don't need it: the triggers are installed by the engine on every synced table, and `engine.setup()` (or the startup check) reinstalls a dropped one and reports it.

A client tracking its loads for eviction (`eviction: { maxRows }`) may drop the rows of loads it used longest ago, with their coverage; it reads those collections as incomplete and loads them again, and stops asking for their addresses. The server keeps no state about what a client holds beyond the interest cache.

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

## Schema ids

A client names its schema with one **schema id** on every request: the `ClientDB-Schema` header on HTTP, and `schema` in the WebSocket `hello` (browsers can't set WebSocket headers).

- **The manifest:** the models the client syncs, each with its hash from the schema IR, `{ "issue": "3f2a9c1b", "team": "9c1b3f2a" }`.
- **The id:** the first 32 hex digits of the SHA-256 of the manifest's canonical JSON: keys sorted, no spaces, UTF-8. `spec/hashes.json` lists manifests and their ids; an implementation computes the same.
- **What the server knows:** every release records its own manifest in `clientdb.schemas` when it sets up or starts. A server resolves a request's id to its manifest, and from there to the models whose hash the client shares with it:
  - it delivers rows and invalidations only of those models, on every endpoint (bootstrap, pull, live, loads, revalidation, queries, force sync);
  - it refuses writes to the others (`SchemaOutdated`).
- **An id the server doesn't know** (a client newer than the server's release, during a deploy) is answered `SchemaUnknown`: HTTP 412 `{ type: "error", code: "SchemaUnknown", message }`, or on the WebSocket that `error` and close code 4412. The client sends its manifest once, `POST /schema { models }`. The server computes the id itself (a client never chooses it), stores the manifest, and answers `{ schema }`; the client then retries.
- **A request without `ClientDB-Schema`** is malformed: 400 `BadRequest`.

`meta` and the WebSocket `hello` carry `schema` (the server's id) and `compatibility`, which the server computes:

- `current`: the client's manifest is the server's;
- `updateAvailable`: every model the client has has the same hash on the server, and no read rule of one of them follows an edge or parent to a model it lacks. It keeps syncing and writing;
- `reloadRequired`: otherwise. The client stops syncing with `SchemaOutdated`, refuses local writes and asks the user to reload.
