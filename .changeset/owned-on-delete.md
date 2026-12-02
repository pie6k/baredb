---
"@clientdb/schema": minor
"@clientdb/prisma": minor
---

`owned` no longer silently overrides `onDelete`. `belongsTo(…, { owned: true, onDelete })` is a type error and throws (owned relations always cascade), and `fromPrisma`'s `owned` refuses a relation whose schema.prisma `onDelete` isn't `Cascade`, so deleting a parent with Prisma Client and with clientdb does the same thing.
