---
"@clientdb/server": patch
"@clientdb/prisma": patch
---

Devices' changes can run your own server logic in the same transaction.

- `createEngine({ transaction })` opens the transaction a client's change is written in. `prismaTransaction(prisma, { timeoutMs, maxWaitMs, isolationLevel })` from `@clientdb/prisma` uses Prisma's interactive transactions on Prisma 5, 6 and 7, and maps Prisma's errors onto Postgres SQLSTATEs, so constraint violations are worded and conflicts retried as before.
- `createEngine({ beforeCommit(writes, $) })` sees every row a client transaction wrote (`writes.of(model)`, typed by model, cascades included), before it commits, in the same transaction. It can write with `$.transaction` (your ORM's transaction client) or `$.sql`. Throwing refuses the whole transaction.
- `$.afterCommit(work)` runs work once the transaction committed and never for one that rolled back. A failure is logged and never undoes the commit.
- Decimal columns of Prisma-managed tables are read as text, exactly as stored, whichever driver runs the query.
