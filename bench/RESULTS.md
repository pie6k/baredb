# Client benchmark results

`pnpm bench` (Node 22, `--expose-gc`). The workload mirrors the legacy baseline: 100 owners, N dogs
with 4 fields, dogs indexed by `ownerId`. Legacy numbers (MobX `@clientdb/core`) are in parentheses.

Latest run (phase 2, 2026-11-29):

| Backend | Rows | Ingest µs/row | Create µs/row (legacy) | Heap B/row (legacy) | Hydrate µs/entity | First indexed query ms (legacy) | 100 indexed queries ms (legacy) | 100 `update()` ms (legacy) | Observed field write µs |
|---|---|---|---|---|---|---|---|---|---|
| signals | 10,000 | 0.769 | 10.2 (30.98) | 185 (8531) | 0.265 | 0.08 (18.8) | 3.68 (22.9) | 1.19 (0.79) | 24.59 |
| signals | 50,000 | 0.594 | 10.35 (30.47) | 169 (8517) | 0.231 | 0.09 (116.8) | 18.97 (372.8) | 5.46 (0.39) | 24.89 |
| signals | 100,000 | 0.85 | 9.8 (26.61) | 169 (4321) | 0.195 | 0.13 (236.5) | 14.57 (1499.5) | 0.96 (0.47) | 40.7 |
| mobx | 10,000 | 0.467 | 10.3 (30.98) | 182 (8531) | 0.102 | 0.08 (18.8) | 1.59 (22.9) | 0.98 (0.79) | 12.56 |
| mobx | 50,000 | 0.802 | 9.55 (30.47) | 169 (8517) | 0.2 | 0.19 (116.8) | 5.51 (372.8) | 0.9 (0.39) | 24.09 |
| mobx | 100,000 | 0.982 | 10.4 (26.61) | 169 (4321) | 0.124 | 0.17 (236.5) | 18.4 (1499.5) | 1 (0.47) | 39.09 |

Column notes:
- **Ingest** is the bootstrap path (rows as arrays, no entity objects). The legacy core had no equivalent; its only path was `create`.
- **Create** is an optimistic local create: a transaction, an outbox entry and an undo record per call.
- **Hydrate** is the cost of materializing entity wrappers on first access (`db.dog.all`).
- **`update()`** is slower than the legacy in-memory update (~10 µs vs ~5 µs) because every call is a full synced transaction with undo bookkeeping; the legacy update did no sync work.
- **Observed field write** is one assignment while an effect observes the field and a collection that filters on that column. Collections track per-column dependencies, so the cost grows with the size of the observed index bucket (1,000 rows at 100k). Incremental view maintenance for filtered collections is the planned fix.
