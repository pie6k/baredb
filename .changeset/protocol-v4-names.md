---
"@clientdb/core": minor
"@clientdb/server": minor
"@clientdb/client": minor
---

Protocol 4: one name per concept on the wire.

- Every message, action, operation and access-plan atom and condition is tagged `type` (messages used `t`).
- Fields holding a sync id end in `syncId`, and bare log numbers are stamps: `since` is `sinceSyncId` (pulls and the WebSocket `hello`, whose stream fields are the `StreamStart` type, replacing `Hello`), a transaction's `base` is `baseSyncId`, `Replay.since` is `sinceStamp`, and a replay answer's `through` is `stamp`. `interestChange.base` is `baseHash`.
- `meta` no longer carries `protocol` (the header says it).
- Breaking: transactions stored in IndexedDB by an earlier version lose their `base` (they are resent as first attempts).
