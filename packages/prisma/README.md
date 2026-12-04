# @clientdb/prisma

Prisma integration for [clientdb](https://clientdb.com). Start from the Prisma schema you already have: this package turns its models into the clientdb schema that types your queries, permissions and components, and keeps your data in your own tables. It works with Prisma 5, 6 and 7, and installs nothing of Prisma itself.

## Install

```bash
npm install @clientdb/prisma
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

clientdb needs no Prisma models or migrations of its own. The engine keeps its tables in a Postgres schema `clientdb` (which Prisma never sees) and installs the triggers that pick up writes your server makes with Prisma, raw SQL or other services. It does so on start, or when you run `npx clientdb setup <engine module>` (`--print-sql` prints the SQL for a migration of your own instead).

Build the schema from the generated models:

```ts
// src/sync/schema.ts
import { fromPrisma } from "@clientdb/prisma";
import { prismaModels } from "@/generated/clientdb"; // written by the generator above

// Auth models (Session, Account, …) never sync. Columns that look secret need a decision:
export const schema = fromPrisma(prismaModels, {
  omit: { User: ["passwordHash"] }, // stays on the server
  models: {
    User: { load: "eager" }, // every row the session may read arrives at startup
    Todo: { load: "eager" },
    // Comments arrive with their todo. onDelete comes from schema.prisma: with onDelete: Cascade on the
    // relation, a todo's comments are deleted with it on every device too.
    Comment: { relations: { todo: { eager: true } } },
  },
});
export type Schema = typeof schema;
```

Every model syncs except the auth models (`Session`, `Account`, …) and those in `exclude: [...]`; `sync: [...]` lists the only models that sync instead, and `syncAuthModels: true` opts the auth models in. Models in `serverOnly: [...]` stay on the server, where rules can still read them.

`models` takes, per Prisma model: `load`, `id: { prefix }` for prefixed ids, `restricted` fields, `archivable` (with `archivedAt DateTime?` and `archivedBy String?` columns in the model), and `relations: { todo: { eager: true } }` on the relation fields that hold the foreign key. A relation's `onDelete` is its referential action in `schema.prisma`: `Cascade` deletes (and archives) the rows with their target, `SetNull` clears the key, anything else restricts. Unknown models, fields, relations and relation options, a list-side relation, a prefix on a non-string id and `archivable` without its columns are type errors on the offending key.

A lazy model loads by each of its foreign keys (`WHERE "todoId" = $1`), so give each one an index: `@@index([todoId])` in `schema.prisma`. Postgres doesn't index foreign keys on its own.

A column whose name looks secret (token, secret, hash, password, salt, key) must be in `omit`, in `models.<Model>.restricted` or in `notSecret` before the schema builds, so a new `apiToken` column can't leak to devices. A `/// @clientdb.omit` comment in `schema.prisma` works like `omit`.

To run your own Prisma code in the same transaction as a device's change, create the engine with `transaction: prismaTransaction(prisma)` and a `beforeCommit` hook; see [Server logic in the same transaction](https://clientdb.com/docs/server/engine#server-logic-in-the-same-transaction).

See [Prisma](https://clientdb.com/docs/schema/prisma) and the [quick start](https://clientdb.com/docs/quick-start). Full documentation: [clientdb.com/docs](https://clientdb.com/docs).

## License

FSL-1.1-ALv2 (the Functional Source License): you can use it for any purpose, such as running the backend of your own apps, except offering it to others as a competing product or service. Each version becomes Apache-2.0 two years after its release. See [LICENSE](LICENSE) and the [overview of clientdb's licenses](../../LICENSE.md).
