# @clientdb/schema

Models, fields and relations for [clientdb](https://clientdblib.vercel.app), written in TypeScript. The schema is shared by your server and your clients and types everything else: queries, permissions and components.

If you use Prisma, you don't write this by hand: [`@clientdb/prisma`](../prisma) builds the schema from your Prisma models.

## Install

```bash
npm install @clientdb/schema
```

## Example

```ts
// src/sync/schema.ts
import { createSchema, model, t } from "@clientdb/schema";

// Every model has a uuid `id`, generated on the device; `id: t.uuid({ prefix: "pay" }).id()` prefixes it.
const user = model({ name: t.string() }, { load: "eager" });
const project = model({ name: t.string() }, { load: "eager" });
const member = model(
  {
    // Adds the `userId` column, `member.user` and `user.memberships`.
    user: t.belongsTo("user", { inverse: "memberships" }),
    project: t.belongsTo("project", { inverse: "members" }),
    role: t.enum(["member", "admin"]).default("member"),
  },
  { load: "eager" },
);
const todo = model({
  project: t.belongsTo("project", { inverse: "todos" }),
  author: t.belongsTo("user", { inverse: "todos" }),
  title: t.string(),
  done: t.boolean().default(false),
  isPrivate: t.boolean().default(false),
  createdAt: t.timestamp().defaultNow(),
});

// Models are named by their key. Models without `load: "eager"` load when first read.
export const schema = createSchema({ user, project, member, todo });
export type Schema = typeof schema;
```

`exportSchema(schema)` writes the schema as JSON (`clientdb.schema.json`), which the [Swift client](../../swift) generates its models from.

See [Schema](https://clientdblib.vercel.app/docs/schema). Full documentation: [clientdblib.vercel.app/docs](https://clientdblib.vercel.app/docs).

## License

Apache-2.0. See [LICENSE](LICENSE).
