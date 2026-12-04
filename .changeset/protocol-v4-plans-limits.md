---
"@clientdb/core": minor
"@clientdb/server": minor
"@clientdb/client": minor
---

Protocol 4: every read answer carries the access plan when the client's differs, and the server announces its limits.

- Bootstrap `meta`, `POST /partial`, `/query`, `/revalidate` and `/force-sync` answers carry `plan` unless `ClientDB-Plan-Hash` names the server's; the client keeps it, so a load computed under a new plan no longer needs another round trip.
- `meta` and the WebSocket `hello` carry `limits: { loads, forceSyncIds, bodyBytes }` (1,000, 100 and the server's `bodyLimit`). Clients split partial loads and force syncs by them and merge the answers; a request over a limit is refused with `BadRequest`.
