---
"@clientdb/server": patch
---

Faster inline drains from many serverless instances. A drain that waited for another instance's drain returns when that one left nothing queued, instead of racing for the lock again. Drains take fewer round trips (the head lock and the queue batch in one statement, the log and the head in one), and followers are notified after the drain commits in a transaction that doesn't wait for its flush: a transaction that notifies holds Postgres's notification lock until its commit is on disk, so drains that notified serialized on each other's fsync. 8 instances: 650 → 1,050 pushes/s.
