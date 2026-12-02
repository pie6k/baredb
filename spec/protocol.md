# Wire protocol v2

JSON everywhere; streams are NDJSON (one JSON value per line). Message shapes are in `protocol.schema.json`, and the server's output is validated against it in tests. Version: `PROTOCOL_VERSION = 2`, sent in `meta`, `hello` and pull requests. A server answers a mismatched version with an `error` (`code: "ProtocolMismatch"`). A schema hash mismatch makes the client stop with `SchemaOutdated` and reload.

## Encoding

- **Rows down** (server → client) are arrays in schema field order (`clientdb.schema.json`, `id` first): `upsert.row`. Bootstrap rows are wire rows `[...fields, revision, groups]`.
- **Operations up** (client → server) are keyed by field name. The server validates every name, and a client built against another schema version can't silently write the wrong column.
- Timestamps are epoch milliseconds; decimals are strings (`"49.00"`); JSON fields carry any JSON value.
- **Generated fields** (`generated: true` in the schema) are filled in by the database. A client's `create` carries them as null and its `update` never names them; the server refuses either otherwise (`Validation`). The upsert of the created row carries the generated values.

## Endpoints (base URL `…/sync`)

| Request | Response |
|---|---|
| `GET /bootstrap[?models=a,b]` | NDJSON: `meta`; then per `eager` model, `rows`* and `done`; then `end`. With `models`, only those models are sent (a client refetching models whose hash changed). |
| `POST /pull`, body `PullRequest` | NDJSON: `meta`; `actions`* (group delta, snapshot of newly granted groups, the log range compacted to the latest action per row); `end` with `syncId`, `confirmed`, `rejected`. Or `reset` when the client's `since` is ahead of the server (start over with a bootstrap). Pushed `transactions` are applied before pulling. |
| `POST /push`, body `{ clientId, transactions }` | `{ results: [{ clientTransactionId, ok, duplicate?, rejection? }] }` |
| `GET /partial?model=&field=&key=` | JSON array of `upsert` actions: visible rows of `(model, field = key)`, or the whole model without `field`. `field` must be one of the model's `loadKeys`; other loads return nothing. |
| `POST /partial`, body `{ loads: [{ model, field, key }] }` | The same for several loads at once (a client's reads in one tick), rows deduplicated |
| `WS /live` | client sends `hello` (a `Hello`), then `transactions`; server sends `hello` (the verified `viewer`) first, then `packet` and `error` |

**Auth:** HTTP requests send `Authorization: Bearer <token>`. WebSocket clients send `?token=` because browsers can't set WebSocket headers. Cookies work for same-origin HTTP. The server derives the viewer from these credentials only, and reports it back as `viewer` in every `meta` (and in the WebSocket `hello`): `{ model, id }` for a row of the viewer model, or `null` for anonymous sessions. Clients never send their viewer; stored local data belongs to the viewer it was stored for, and a client that sees another viewer deletes it.

## Semantics the client relies on

- `syncId` values increase in commit order, and log entries are gap-free.
- **Exactly once:** each transaction is applied once per `(clientId, clientTransactionId)`. Resends are confirmed without effect.
- A client's own transactions come back in `confirmed` or `rejected`, in the packet that contains (or follows) their effects. The `pending` list in a pull lets the server confirm transactions it already applied.
- **Upserts always carry the full row.** `groups` lists the viewer-visible routing groups of the row.
- **Deletes:** `delete` with `moved: true` means the row left the viewer's groups. Without `moved`, the row was deleted on the server, and its owned children are deleted with it.
- `groups` actions change the viewer's memberships; the rows of newly granted groups follow in the same response or packet.
- `invalidate` asks the client to re-fetch a model through `/partial` without `field`.
