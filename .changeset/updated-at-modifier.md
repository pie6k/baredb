---
"@clientdb/schema": minor
"@clientdb/core": minor
"@clientdb/client": minor
"@clientdb/server": minor
"@clientdb/prisma": minor
---

`updatedAt` fields now change on every update, as documented. Declare them with the field modifier `updatedAt: t.timestamp().updatedAt()` (the `updatedAt` model option is removed and throws; `fromPrisma` maps `@updatedAt` to it). The client stamps the field at once on every update that changes another field (optimistically, and the operation carries the value), the server stamps it on updates made on the server (system writes, mutators) on engine-owned tables too, and field permissions (`update.fields`) never need to list it. Previously the field was only set on insert, except on Prisma tables, where clients didn't receive the new value until a reconcile. `dirtyFields` doesn't list stamped fields. New: `completeUpdate` in `@clientdb/core` (`spec/replica.md` §4.1), mirrored by the Swift client.
