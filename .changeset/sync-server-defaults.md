---
"@clientdb/server": minor
---

`createSyncServer` serves under `/api/sync` by default, the client's default `url`, instead of `/sync`, so an unconfigured server and client meet. Pass `basePath: "/sync"` to keep the old path. It also accepts `warnUntracked`, like the fetch and Next.js handlers.
