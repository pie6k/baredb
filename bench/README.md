# Benchmarks

| Command | What it measures |
|---|---|
| `yarn bench` | The client: ingest, creates, queries, memory per row (`RESULTS.md`). |
| `CLIENTDB_TEST_PG=… yarn bench:server` | One engine process in-process: bootstrap, write latency, throughput, access changes. |
| `CLIENTDB_TEST_PG=… yarn bench:prisma` | Engine-owned tables vs Prisma-managed tables. |
| `CLIENTDB_TEST_PG=… yarn bench:scale` | A Linear-shaped workload with every role in its own processes (below). |

Results of all of them are summarized on the docs' benchmarks page (`web/content/docs/reference/benchmarks.mdx`).

## `bench:scale`

An issue tracker: users, teams, team members, issues and comments, in Prisma-managed tables (`scale/schema.prisma`)
with clientdb's capture triggers. Read access follows membership (`scale/app.ts`): a viewer reads the teams it is a
member of (a `defineRule`), their members, issues and comments. Every user belongs to two teams.

Processes, all on this machine:

- **Postgres** (whatever `CLIENTDB_TEST_PG` points to). Each run gets a fresh database cloned from a template
  that is seeded once per dataset (and adopted by `engine.migrate()`), so runs start from the same state.
- **Sync servers** (`scale/server.ts`, `INSTANCES` of them): `createEngine` + `createSyncServer` behind a Node HTTP
  server, with `engine.start()` (background sequencing, WebSockets).
- **Writers** (`scale/writer.ts`, `WRITERS`, default 2): the app's own writes through Prisma Client at an open-loop
  target rate. The mix: 55% issue updates, 30% new comments, 10% new issues, 5% an issue update and a comment in one
  transaction. clientdb sees them only through the capture triggers. Each write carries a key and its commit time.
- **Simulated clients** (`scale/clients.ts`, up to 2,500 per process): speak the wire protocol without a replica.
  `ws` clients bootstrap lazily (position and groups) and then stay on a WebSocket; `poll` clients pull over HTTP
  every `POLL_MS`; `bootstrap` clients each run one full NDJSON bootstrap at once.
- **Real clients** (`scale/fullClients.ts`, suite `full`): `createDatabaseClient` with a full in-memory replica,
  to check that the simulated clients measure what an app sees.

What is measured where:

- **Write latency**: in the writer, around the Prisma call (includes the trigger's work).
- **Commit → visible**: from the writer's commit (wall clock, relayed to the client processes) to the client
  receiving the packet with the key (simulated clients) or to the value being readable from the model (real
  clients). Every client that may read the row is expected to get it; **missed** counts those that didn't
  within 3 s after the step.
- **CPU**: from `/proc`, per role, in percent of one core (Postgres: all its processes, including exited
  backends). **Machine** is all cores.
- **Server memory, event loop, pool**: reported by each server process (`GET /bench/metrics`), peak per step.
- **Database**: commits/s, tuples written/s, cache hit ratio (`pg_stat_database`) and the top statements
  (`pg_stat_statements`, when installed), per step, in the results JSON.

Suites (`SUITES`, default all):

| Suite | Sweep | Fixed |
|---|---|---|
| `rate` | `RATES` writes/s (50 … 3,000), stops at saturation | `BASE_CLIENTS` WebSocket clients (1,000) |
| `clients` | `CLIENTS` WebSocket clients (100 … 10,000) | `RATE` writes/s (300) |
| `poll` | `POLL_CLIENTS` HTTP polling clients (100 … 5,000) | `RATE`, `POLL_MS` (5,000) |
| `bootstrap` | `STORMS` clients bootstrapping at once (1 … 1,000) | `RATE` |
| `full` | — | `BASE_CLIENTS` simulated + `FULL_CLIENTS` (20) real clients |

Datasets (`DATASET`): `100k` (10,000 users, 200 teams; 130k rows, ~1,400 rows per viewer), `1m` and `10m` (the
same users and active teams, with 1,800 and 19,800 more teams nobody reads: bigger tables, same rows per viewer),
`wide` (20 teams of 5,000 issues; ~24,000 rows per viewer), or a JSON `Dataset`. `RESEED=1` seeds the template
again (and reports the adoption time).

Other knobs: `WARMUP_S`, `MEASURE_S` (5 and 20 s per step), `INSTANCES`, `POOL_MAX`, `SNAPSHOTS=1` (in-memory
bootstrap snapshot store), `PROFILE=1` (`--cpu-prof` of each server; summarize with
`node --import tsx bench/scale/profile.ts <file>.cpuprofile`), `KEEP_DB=1`, `LABEL`.

Each run writes `bench/results/scale/<time>-<label>-<dataset>.json` with every step's numbers and the hardware and
Postgres settings.

Limits of the setup: one machine, loopback network (no latency, no bandwidth limit), clients that share the CPU
with the server and Postgres, and simulated clients that don't apply rows. Treat the numbers as the cost of the
engine and the database on this hardware, not as what users on the internet would see.
