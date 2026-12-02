# @clientdb/prisma

Prisma integration for [clientdb](https://clientdblib.vercel.app). Start from the Prisma schema you already have: this package turns its models into the clientdb schema that types your queries, permissions and components, and keeps your data in your own tables.

## Install

The packages aren't on npm yet. Add the clientdb repository to your monorepo and depend on the package from source ([installation](https://clientdblib.vercel.app/docs/installation)):

```json
{
  "dependencies": {
    "@clientdb/prisma": "workspace:*"
  }
}
```

## Example

Add the generator to your Prisma schema:

```prisma
// prisma/schema.prisma
generator clientdb {
  provider = "clientdb-prisma"
  output   = "../src/generated/clientdb"
}
```

Then add clientdb's bookkeeping tables and the triggers that pick up writes your server makes with Prisma, as ordinary Prisma migrations:

```bash
npx clientdb-prisma models >> prisma/schema.prisma
npx prisma migrate dev --name clientdb
npx clientdb-prisma triggers > prisma/migrations/20261202_clientdb_triggers/migration.sql
npx prisma migrate dev
```

Build the schema from the generated models:

```ts
// src/sync/schema.ts
import { fromPrisma } from "@clientdb/prisma";
import { prismaModels } from "@/generated/clientdb"; // written by the generator above

// Auth models (Session, Account, …) never sync. Columns that look secret need a decision:
export const schema = fromPrisma(prismaModels, {
  omit: { User: ["passwordHash"] }, // stays on the server
  owned: ["Comment.todo"], // comments belong to their todo (onDelete: Cascade in schema.prisma)
  load: { Comment: "partial" }, // fetched per todo, the first time they are read
});
export type Schema = typeof schema;
```

A `"partial"` model loads by each of its foreign keys (`WHERE "todoId" = $1`), so give each one an index: `@@index([todoId])` in `schema.prisma`. Postgres doesn't index foreign keys on its own.

A column whose name looks secret (token, secret, hash, password, salt, key) must be in `omit` or in `notSecret` before the schema builds, so a new `apiToken` column can't leak to devices. A `/// @clientdb.omit` comment in `schema.prisma` works like `omit`.

See [Prisma](https://clientdblib.vercel.app/docs/schema/prisma) and the [quick start](https://clientdblib.vercel.app/docs/quick-start). Full documentation: [clientdblib.vercel.app/docs](https://clientdblib.vercel.app/docs).

## License

FSL-1.1-ALv2 (the Functional Source License): you can use it for any purpose, such as running the backend of your own apps, except offering it to others as a competing product or service. Each version becomes Apache-2.0 two years after its release. See [LICENSE](LICENSE) and the [overview of clientdb's licenses](../../LICENSE.md).
