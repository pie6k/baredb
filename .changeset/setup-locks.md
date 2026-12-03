---
"@clientdb/server": patch
---

Setup no longer deadlocks with writes in progress. It skips idempotent DDL whose objects already exist (so setup with nothing to change locks no table), locks the tables whose capture triggers it replaces before touching schema `clientdb` (the order writers take them in), waits at most 3 s for a lock, and retries on deadlock, serialization failure or lock timeout. `clientdb setup --print-sql` against an existing database prints only what is missing.

The startup readability check proves a relation through a narrower membership (`isAdmin(row.team)` where the team is readable through `isMember(team)`), so it no longer warns about those.
