---
"@clientdb/prisma": patch
"@clientdb/schema": patch
"@clientdb/server": patch
---

`fromPrisma` rough edges:

- Creating a row of a model whose omitted column is required without a database default is refused with a `Validation` error naming the column, instead of failing in Postgres with a 500 (`ExternalModelStorage.requiredOmitted`).
- On the server in development, `fromPrisma` notes once which columns change shape on clients: `BigInt` columns (numbers, exact up to 2^53) and `cuid()`/`ulid()`/`nanoid()` defaults (UUIDv7 from clients).
- `clientdb-prisma triggers` finds `triggers.sql` when the generator block relies on the default output.
