---
"@clientdb/core": patch
"@clientdb/server": patch
"@clientdb/client": patch
---

Open tabs survive deploys that only add models.

- **Per-model hashes:** `meta` carries the server's `modelHashes`. Clients send theirs in the bootstrap query, in pulls and in the WebSocket `hello`. The server sends each client only the models whose hash matches. A client that sends none gets every model, as before.
- **`db.$version`:** it is `"current"`, `"updateAvailable"` or `"reloadRequired"`.
  - `"updateAvailable"` means the server only added models. The client keeps syncing and writing.
  - `"reloadRequired"` means a model the client has changed or is gone on the server, or a read rule of one of its models now depends on a model it lacks. The client stops syncing (`$status` is `"outdated"`), and every local write throws `SchemaOutdatedError`.
- **`onReloadRequired({ reload })`:** it runs once when the client needs a reload. By default the client asks with `confirm()` and reloads.
- **`schemaVersion(client, server, plan)`:** `@clientdb/core` exports the comparison.
- **Swift:** `db.version`, `SyncOptions(onReloadRequired:)` and the same protocol fields.
- **Deploys:** the docs now say to run setup when the new release starts serving (the default `setup: "auto"`), not in the build. Once setup runs, the release still serving refuses sync requests, so run in the build, that would last the whole build.
