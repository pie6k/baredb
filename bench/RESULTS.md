# Client benchmark results

`pnpm bench` (Node 22, `--expose-gc`). The workload mirrors the legacy baseline: 100 owners, N dogs
with 4 fields, dogs indexed by `ownerId`. Legacy numbers (MobX `@clientdb/core`) are in parentheses.

Latest run (incremental collections, 2026-11-30):

| Backend | Rows | Ingest µs/row | Create µs/row (legacy) | Heap B/row (legacy) | Hydrate µs/entity | First indexed query ms (legacy) | 100 indexed queries ms (legacy) | 100 `update()` ms (legacy) | Observed field write µs |
|---|---|---|---|---|---|---|---|---|---|
| signals | 10,000 | 0.643 | 8.17 (30.98) | 194 (8531) | 0.546 | 0.06 (18.8) | 2.63 (22.9) | 4.65 (0.79) | 10.87 |
| signals | 50,000 | 0.537 | 8.52 (30.47) | 177 (8517) | 0.878 | 0.13 (116.8) | 18.15 (372.8) | 1.66 (0.39) | 13.11 |
| signals | 100,000 | 0.913 | 9.77 (26.61) | 177 (4321) | 0.55 | 0.13 (236.5) | 13.84 (1499.5) | 1.56 (0.47) | 14.15 |
| mobx | 10,000 | 0.446 | 10.46 (30.98) | 192 (8531) | 0.095 | 0.11 (18.8) | 2.8 (22.9) | 0.96 (0.79) | 18.08 |
| mobx | 50,000 | 0.801 | 10.47 (30.47) | 177 (8517) | 0.114 | 0.12 (116.8) | 8.93 (372.8) | 1.19 (0.39) | 15.05 |
| mobx | 100,000 | 0.759 | 11.45 (26.61) | 177 (4321) | 0.186 | 0.16 (236.5) | 15.5 (1499.5) | 0.93 (0.47) | 6.4 |

With incremental collections, the observed field write no longer grows with the size of the index bucket. In phase 2 it was 25–41 µs (signals, 10k–100k rows). What remains is the cost of the write path itself (draft, recompute, notifications). Timings for small operations vary by a few µs between runs.

Column notes:
- **Ingest** is the bootstrap path (rows as arrays, no entity objects). The legacy core had no equivalent; its only path was `create`.
- **Create** is an optimistic local create: a transaction, an outbox entry and an undo record per call.
- **Hydrate** is the cost of materializing entity wrappers on first access (`db.dog.all`).
- **`update()`** is slower than the legacy in-memory update (~10 µs vs ~5 µs) because every call is a full synced transaction with undo bookkeeping; the legacy update did no sync work.
- **Observed field write** is one assignment while an effect observes the field and a collection that filters on that column. Observed collections are maintained incrementally from row change events (O(log n) per affected collection); unobserved collections fall back to a cached recompute.


# Server benchmark results

`CLIENTDB_TEST_PG=… pnpm bench:server`: the issues example (design doc §3.5) with 20,000 visible and 5,000 hidden issues in one team, on local Postgres 16 (same machine, Node 22). One admin and one member client are connected.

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
| Push of one transaction incl. inline sequencing, p50 / p99 | 2.23 / 4.5 ms |
| Pull with nothing new, p50 / p99 | 0.77 / 3.8 ms |
| Push + pull in one request (`POST …/pull` with `txs`), p50 / p99 | 2.75 / 4.86 ms |
| Pull after 1,000 changes (compacted, streamed) | 10.2 ms, 369 KB |
| Throughput, 8 concurrent serverless instances (each push sequences inline) | 1,357 tx/s |

Inline sequencing passes are serialized by a transaction-scoped advisory lock (that is what keeps ids in commit order). Under heavy concurrent writes this caps throughput below the background sequencer, which batches more per pass. Pulls also sequence before reading, so a quiet deployment needs no background process at all.

## Prisma-managed tables (`pnpm bench:prisma`, ShareKit schema)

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
