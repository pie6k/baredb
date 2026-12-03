---
"@clientdb/schema": minor
"@clientdb/core": minor
"@clientdb/client": minor
"@clientdb/react": minor
"@clientdb/mobx": minor
"@clientdb/server": minor
"@clientdb/prisma": minor
---

A new sync engine (wire protocol v3, `docs/sync-architecture.md`). Clients and servers of this version only talk to each other; stored client data from earlier versions is fetched again.

**Setup without migrations.** The engine keeps its bookkeeping in its own Postgres schema, `clientdb`, and installs one capture trigger per synced table when it first starts (`createEngine({ setup: "auto" })`, the default). `npx clientdb setup <module>` does it from a deploy step, and `--print-sql` prints the SQL for a migration of your own (then use `setup: "verify"`, which refuses to serve until it matches). Nothing goes into `schema.prisma` anymore: `npx clientdb-prisma models` and `npx clientdb-prisma triggers` are gone, and so are the `Clientdb*` Prisma models, the `clientdb_*` tables and adopting existing rows. Every write to a synced table syncs (Prisma, raw SQL, other services, cascades); a statement over `bulkRows` rows (default 1,000) or a `TRUNCATE` is logged as one invalidation. `engine.changed()`, `engine.reconcile()`, `engine.resync()`, `engine.uncaptured()`, the `warnUntracked` handler option and `resyncInvalidateThreshold` are removed. A write sends `pg_notify` only when it finds the queue empty.

**Access as tokens and an access plan.** Read rules compile into an access plan that the server sends to clients. Viewers hold tokens (`user|<id>`, `team.member|<teamId>`, `claim:staff|*`); a change is routed by the tokens its old and new values name and decided per recipient from the change itself. Clients evaluate the plan over what they hold, so rows readable through a parent (`$.canRead(row.parent)`) leave with it, and every answer ships the parents its rows need. `db.$groups` is now `db.$tokens`; the `onAccessRemoved` hook receives `tokens`.

**Required relations a viewer may not read.** The engine warns at startup when the rules don't prove a required relation's target readable wherever its row is. `t.belongsTo(…).mayBeUnreadable()` (Prisma: `models.<Model>.relations.<relation>.mayBeUnreadable`) types it nullable on clients; the schema IR exports the flag.

**Revalidation instead of reloads.** `POST …/revalidate` reads what a client holds again with per-item digests (unchanged items answer `same`). Clients revalidate after an invalidation, a gained token, a plan change (a deploy with new rules), or when the server pruned its log past them (the `revalidate` answer); `reset` is only for a server restored from a backup. Every answer carries the position it was read at, and clients apply it once their stream reached it.

**Lazy clients receive only what they hold.** Lazy clients send their interest (rows and collections they hold); the server delivers changes of those only. Pulls name the interest by an order-independent hash and send only what changed (`interestHash`, `interestChange`; `interestUnknown` when the server lacks the set), so an idle pull stays small at any held-row count. Answers read behind the stream ask for a replay of what their rows received since.

**Force sync** reads rows again from the database for the caller and applies them as a revalidation (`{ missing }`).

**Swift**: `ClientDBCore` implements protocol v3 and passes every conformance vector; the client revalidates, sends interest by hash, and stores tokens and the plan (SQLite layout v3: older stored data is dropped and fetched again).
