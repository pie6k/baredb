---
"@clientdb/server": patch
---

The capture trigger records nothing for an update that changes only columns the schema doesn't sync, such as columns `fromPrisma` omits (upload progress, last-seen times), whether it updates one row or many. It compares only the synced columns and the key. Existing triggers are replaced at the next setup.
