---
"@clientdb/schema": patch
"@clientdb/server": patch
"@clientdb/prisma": patch
---

Refusals in the app's words.

- **`defineMessages`:** `createEngine({ messages: defineMessages(schema, { conflict, forbidden, fallback }) })` words what devices are told when the server refuses a change.
  - `conflict` covers duplicates, by model and unique key (`tag: { "teamId,nameKey": "…" }`).
  - `forbidden` covers rule refusals, by model and operation.
  - `fallback` covers everything else, by code.
  - Models, keys and operations are typed, and checked when the module loads.
- **Duplicates by key:** they are recognized through Postgres's catalog (the index's table and columns), never by index name. Without the index name, as with Prisma 5 and 6, the failed statement's model and the key columns in Postgres's detail are used.
- **`TransactionRejected(code, message)`:** thrown from `beforeCommit`, it refuses with the app's message. `validate`'s messages also pass through as they are.
- **Composite unique keys:** schemas declare them with the `unique` model option. Engine-owned tables get a unique index for each. `Field` has a `Unique` type flag, so `.unique()` fields count as keys too.
- **Prisma:** the generator emits `@@unique` keys (`uniqueIndexes`, Prisma 5, 6 and 7), and `fromPrisma` reads them and `@unique` foreign keys, plus `models.<Model>.unique` for keys `schema.prisma` can't declare.
