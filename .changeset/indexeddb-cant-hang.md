---
"@clientdb/client": patch
---

`indexedDb()` storage can't hang or block.

- Opening, loading and writing time out after 10 seconds (`indexedDb({ timeoutMs })`).
- A load that times out or can't read what is stored deletes the local database. The client then downloads its data again and reports a `LocalStorageError` through `onError`.
- A write that times out fails, and the next one reopens.
- Connections close when another tab upgrades or deletes the database (`versionchange`), so signing out in one tab is never blocked by another, and reopen after the browser closes them.
