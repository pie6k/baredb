# Client benchmark results

`yarn bench` (Node 22, `--expose-gc`). The workload mirrors the legacy baseline: 100 owners, N dogs
with 4 fields, dogs indexed by `ownerId`. Legacy numbers (MobX `@clientdb/core`) are in parentheses.

Latest run (client rebuilt on the `@clientdb/core` Replica, 2026-12-01):

| Backend | Rows | Ingest µs/row | Create µs/row (legacy) | Heap B/row (legacy) | Hydrate µs/entity | First indexed query ms (legacy) | 100 indexed queries ms (legacy) | 100 `update()` ms (legacy) | Observed field write µs |
|---|---|---|---|---|---|---|---|---|---|
| signals | 10,000 | 0.765 | 9.34 (30.98) | 195 (8531) | 0.218 | 0.17 (18.8) | 7.32 (22.9) | 1.55 (0.79) | 11.6 |
| signals | 50,000 | 0.626 | 10.14 (30.47) | 177 (8517) | 0.143 | 0.15 (116.8) | 6.41 (372.8) | 1.15 (0.39) | 11.79 |
| signals | 100,000 | 1.105 | 10.19 (26.61) | 177 (4321) | 0.168 | 0.21 (236.5) | 12 (1499.5) | 1.19 (0.47) | 18.94 |
| mobx | 10,000 | 0.423 | 11.09 (30.98) | 192 (8531) | 0.374 | 0.1 (18.8) | 2.05 (22.9) | 1.31 (0.79) | 10.64 |
| mobx | 50,000 | 0.796 | 10.22 (30.47) | 177 (8517) | 0.158 | 0.18 (116.8) | 6.4 (372.8) | 1.3 (0.39) | 14.09 |
| mobx | 100,000 | 0.889 | 12.53 (26.61) | 177 (4321) | 0.191 | 0.21 (236.5) | 12.1 (1499.5) | 1.48 (0.47) | 25.4 |

Compared with the previous client (`ClientCore`, 2026-11-30):

- **Memory per row and bootstrap ingest:** unchanged. The core takes ownership of incoming row arrays instead of copying them, and records rows for persistence only while storage is attached.
- **Hydration:** faster (0.14–0.37 µs per entity, was 0.1–0.9).
- **`update()`:** faster (1.2–1.5 ms per 100, was 0.9–4.7). There is one local-change representation instead of four.
- **Indexed queries:** roughly equal. Unobserved queries are computed on demand and skip sorting when no `orderBy` is given.
- **Observed field write:** about the same, 11–25 µs, noisy at 100k rows. Each write now builds a change set that the view dispatches to atoms and live queries.

With incremental collections, the observed field write no longer grows with the size of the index bucket. In phase 2 it was 25–41 µs (signals, 10k–100k rows). What remains is the cost of the write path itself (draft, recompute, notifications). Timings for small operations vary by a few µs between runs.

Column notes:
- **Ingest** is the bootstrap path (rows as arrays, no entity objects). The legacy core had no equivalent; its only path was `create`.
- **Create** is an optimistic local create: a transaction, an outbox entry and an undo record per call.
- **Hydrate** is the cost of materializing entity wrappers on first access (`db.dog.all`).
- **`update()`** is slower than the legacy in-memory update (~10 µs vs ~5 µs) because every call is a full synced transaction with undo bookkeeping; the legacy update did no sync work.
- **Observed field write** is one assignment while an effect observes the field and a collection that filters on that column. Observed queries are maintained incrementally from the replica's change sets (O(log n) per affected query); unobserved queries are computed on demand.


# Server benchmark results

`CLIENTDB_TEST_PG=… yarn bench:server`: the issues example (design doc §3.5) with 20,000 visible and 5,000 hidden issues in one team, on local Postgres 16 (same machine, Node 22). One admin and one member client are connected.

| Metric | Result |
|---|---|
| Seeding through the engine (routing + outbox, 500 rows/tx) | 1,994 rows/s |
| Cold bootstrap in-process, admin (25,000 issues) | 151.1 ms |
| Cold bootstrap in-process, member (20,000 issues) | 105.6 ms |
| HTTP NDJSON bootstrap into a client, admin: cold / warm snapshot cache | 195.9 / 92.1 ms |
| Mutation latency (permission checks + routing + outbox), p50 / p99 | 1.17 / 2.74 ms |
| Commit → visible on another client (WebSocket), p50 / p99 | 1.95 / 4.89 ms |
| Throughput, background sequencer, 16 concurrent writers: committed / delivered | 2,855 / 2,848 tx/s |
| Catch-up after 1,000 changes offline (WebSocket reconnect) | 7.1 ms |
| Promote → all 5,000 hidden issues usable on the member's client | 31.5 ms |
| Demote → hidden issues evicted | 12 ms |
| Hide one issue → move-out on the member's client | 3.6 ms |
| Hide an issue with 2,000 comments: per-row re-route / set-based subtree re-tag | 357.6 / 50.5 ms |

## Socket-free mode (serverless: no `engine.start()`, sequencing inline in requests)

Measured through the fetch-standard handler (the same code the Next.js route handlers use), without HTTP networking.

| Metric | Result |
|---|---|
| Push of one transaction incl. inline sequencing, p50 / p99 | 2.21 / 4.23 ms |
| Pull with nothing new, p50 / p99 | 0.76 / 2.47 ms |
| Push + pull in one request (`POST …/pull` with `transactions`), p50 / p99 | 2.78 / 6.45 ms |
| Pull after 1,000 changes (compacted, streamed) | 12.6 ms, 274 KB (protocol v2 rows as arrays; was 369 KB with v1 objects) |
| Throughput, 8 concurrent serverless instances (each push sequences inline) | 1,399 tx/s |

Inline sequencing passes are serialized by a transaction-scoped advisory lock (that is what keeps ids in commit order). Under heavy concurrent writes this caps throughput below the background sequencer, which batches more per pass. Pulls also sequence before reading, so a quiet deployment needs no background process at all.

## Prisma-managed tables (`yarn bench:prisma`, ShareKit schema)

The same schema and permissions on engine-owned tables (`m_*` with inline routing columns) and on Prisma's tables (routing metadata in the `clientdb_row` side table). The data is 10,000 uploads with one file each in one team.

| Metric | Engine-owned tables | Prisma-managed tables |
|---|---|---|
| Bootstrap of a team member (20,000 rows) | 148.5 ms | 153.6 ms |
| Client update, confirmed, p50 / p99 | 1.91 / 3.76 ms | 2.45 / 4.87 ms |
| Client create until sequenced, p50 | 1.72 ms | 2.74 ms |
| Adopting 20,000 rows written by Prisma before clientdb (`engine.migrate()`) | n/a | 1.95 s |
| App write with Prisma (upload and file in `$transaction`), p50: plain / with `engine.track` | n/a | 1.34 / 4.67 ms |

On Prisma tables, each write also updates a side-table row, and each read joins it, which costs about 0.5–1 ms per write. Adoption writes metadata with one statement per page of 500 rows and then runs `ANALYZE` on the side table. Without the `ANALYZE`, Postgres planned side-table lookups on stale statistics (5 ms per lookup instead of 0.2 ms).

Caveats: everything runs on one machine with no network latency, so the numbers measure engine and database work, not the network. Throughput is bounded by the single local Postgres; it varies by roughly ±20% between runs.
