# @clientdb/schema

Models, fields and relations for [clientdb](https://clientdblib.vercel.app), written in TypeScript. The schema is shared by your server and your clients and types everything else: queries, permissions and components.

If you use Prisma, you don't write this by hand: [`@clientdb/prisma`](../prisma) builds the schema from your Prisma models.

## Install

The packages aren't on npm yet. Add the clientdb repository to your monorepo and depend on the package from source ([installation](https://clientdblib.vercel.app/docs/installation)):

```json
{
  "dependencies": {
    "@clientdb/schema": "workspace:*"
  }
}
```

## Example

```ts
// src/sync/schema.ts
import { model, schema as createSchema, t } from "@clientdb/schema";

const user = model("user", { id: t.id(), name: t.string() });
const project = model("project", { id: t.id(), name: t.string() });
const member = model("member", {
  id: t.id(),
  userId: t.uuid(),
  projectId: t.uuid(),
  role: t.enum(["member", "admin"]).default("member"),
});
const todo = model("todo", {
  id: t.id(),
  projectId: t.uuid(),
  authorId: t.uuid(),
  title: t.string(),
  done: t.boolean().default(false),
  isPrivate: t.boolean().default(false),
  createdAt: t.timestamp().defaultNow(),
});

export const schema = createSchema({ user, project, member, todo }, (relations) => [
  relations.belongsTo(member, "userId", user, { as: "user", inverse: "memberships" }),
  relations.belongsTo(member, "projectId", project, { as: "project", inverse: "members" }),
  relations.belongsTo(todo, "projectId", project, { as: "project", inverse: "todos" }),
  relations.belongsTo(todo, "authorId", user, { as: "author", inverse: "todos" }),
]);
export type Schema = typeof schema;
```

`exportSchema(schema)` writes the schema as JSON (`clientdb.schema.json`), which the [Swift client](../../swift) generates its models from.

See [Schema](https://clientdblib.vercel.app/docs/schema). Full documentation: [clientdblib.vercel.app/docs](https://clientdblib.vercel.app/docs).

## License

Apache-2.0. See [LICENSE](LICENSE).
