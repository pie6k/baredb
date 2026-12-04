---
"@clientdb/schema": minor
"@clientdb/core": minor
"@clientdb/server": minor
"@clientdb/client": minor
---

One schema id per request replaces per-model hashes (wire protocol 4).

- **Every request names the client's schema by one id:** the `ClientDB-Schema` header on HTTP, and `schema` in the WebSocket `hello`. The id is the first 32 hex digits of the SHA-256 of the schema's manifest (each synced model with its hash), so URLs stay short however many models there are. `schema.id`, `schema.manifest` and `schemaIdOf(manifest)` come from `@clientdb/schema`, and `spec/hashes.json` lists ids for other implementations to check.
- **Each release records its manifest:** setup and startup write it to `clientdb.schemas` (storage version 3, created by setup). Any release's server resolves a client's id to the models whose hash it shares with them.
  - Only those models' rows reach the client, on every endpoint.
  - Writes to other models are refused with `SchemaOutdated`.
- **Unknown ids:** an id the server doesn't know (a newer client mid-deploy) is answered `SchemaUnknown`, HTTP 412 or WebSocket close code 4412. The client registers its manifest once with `POST /schema` and retries. The server computes the id from the manifest itself, so a client can't register models under another schema's id.
- **The server decides compatibility:** `meta` and the WebSocket `hello` carry `schema` (the server's id) and `compatibility` (`current`, `updateAvailable` or `reloadRequired`). `db.$version` reads it. The client no longer compares hashes, and `schemaVersion()` is gone from `@clientdb/core`; `schemaCompatibility(client, server, plan)` is what the server uses.
- **Breaking:**
  - protocol 4: requests name the protocol in `ClientDB-Protocol`, so 0.8 clients, which don't, get 409 `ProtocolMismatch` and reload once;
  - `SchemaOutdatedError`'s fields are `serverSchema` and `clientSchema`;
  - `$version` is typed `SchemaCompatibility`;
  - Swift: `db.version` is a `SchemaCompatibility`, and `schemaVersion(…)` and `Schema.syncedModelHashes` are replaced by `Schema.id` and `Schema.manifest`.
