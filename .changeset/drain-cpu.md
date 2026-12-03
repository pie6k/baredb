---
"@clientdb/server": patch
---

Less Postgres CPU per captured write. The capture trigger (and an engine write) decides whether to wake the sequencer by comparing the queue's sequence with the drained position instead of counting committed queue entries, which checked every concurrent writer's entries. Existing databases get the new trigger function on the next setup. Concurrent upserts with the engine draining: 7,400 → 10,500 writes/s at 0.21 ms of Postgres CPU each (0.5.0: 8,628 at 0.23).
