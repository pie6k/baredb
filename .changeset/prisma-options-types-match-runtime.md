---
"@clientdb/prisma": patch
---

`fromPrisma`'s types now refuse what it refuses at startup. Each error is on the offending entry and in the runtime's words.

- **Options:**
  - `omit` and `notSecret` for a model that doesn't sync;
  - an empty `sync`;
  - a model in both `sync` (or `exclude`) and `serverOnly`;
  - a `viewer` that doesn't sync;
  - omitting a primary-key field;
  - restricting an id, a foreign key or an omitted field;
  - `load` on a `serverOnly` model;
  - omitted or restricted archive columns.
- **schema.prisma:** fields that can't sync are a type error naming them until they are omitted:
  - `Bytes` and other unsupported types;
  - database-computed defaults;
  - enum values with `@map`;
  - implicit many-to-many relations;
  - composite foreign keys;
  - non-String ids;
  - models without a primary key.
- **Calls without options:** `fromPrisma(prismaModels)` checks secret-looking columns and the schema too.
- **`notSecret` at runtime:** fields the model doesn't have are now refused at startup, as the types already did.
