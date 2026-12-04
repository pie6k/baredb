---
"@clientdb/server": patch
---

`createFetchHandler`, the Next.js handler and `createSyncServer` take `onError`. It's called with every request that failed on the server's side, and with response streams (bootstrap, pull) that failed after they started. `createSyncServer` also reports failed WebSocket upgrades, live connections and session checks. Refusals and invalid requests aren't reported. Without `onError`, failures are logged with `console.error` as before.
