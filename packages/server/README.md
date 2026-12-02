# @clientdb/server

The server half of [clientdb](https://clientdblib.vercel.app): permission rules, the sync engine, and the one endpoint every device talks to. It runs inside your Next.js app or any Node.js server, on the Postgres you already use.

A small rules file per model says who can see and change what. Every read and every write, from every device, goes through those rules, and each device only ever receives the rows its user may see.

## Install

The packages aren't on npm yet. Add the clientdb repository to your monorepo and depend on the package from source ([installation](https://clientdblib.vercel.app/docs/installation)):

```json
{
  "dependencies": {
    "@clientdb/server": "workspace:*"
  }
}
```

## Example

The rules for todos in a small app with projects, members and todos:

```ts
// src/sync/permissions/todo.ts
import { createRules } from "@clientdb/server";
import { schema } from "../schema";

export const { $, rules } = createRules(schema); // the viewer is a row of your user model

const isMember = rules.fn("project", (project) => {
  return project.members.some((member) => {
    return member.userId.is($.viewer.id);
  });
});

export const todoRules = rules("todo", {
  read: (todo) => {
    return $.anyOf({
      shared: [todo.isPrivate.is(false), isMember(todo.project)],
      author: todo.authorId.is($.viewer.id),
    });
  },
  create: {
    when: (todo) => {
      return isMember(todo.project);
    },
    enforce: { authorId: $.viewer.id }, // must equal the signed-in user, or the write is rejected
  },
  update: {
    when: (todo) => {
      return isMember(todo.project);
    },
    fields: ["title", "done"],
  },
});
```

One route serves every read and write, for every model:

```ts
// src/app/api/sync/[...path]/route.ts
import { createEngine, definePermissions } from "@clientdb/server";
import { clientdbHandler } from "@clientdb/server/next";
import { getSession } from "@/lib/auth"; // your auth, e.g. Better Auth
import { todoRules } from "@/sync/permissions/todo";
import { schema } from "@/sync/schema";

const engine = createEngine({ schema, permissions: definePermissions([todoRules]), database: process.env.DATABASE_URL });

export const { GET, POST } = clientdbHandler(engine, {
  // Who is asking: the signed-in user's id, or null
  viewer: async (request) => {
    const session = await getSession(request);
    return session?.userId ?? null;
  },
});
```

On a plain Node.js server, `createSyncServer` adds the realtime WebSocket and plugs into node:http (`attach`), Express (`middleware`), Fastify (`fastify`) or Hono (`fetch`). See [Node.js servers](https://clientdblib.vercel.app/docs/transports/node).

In your deploy step, after your Prisma migrations, run `npx clientdb migrate <module that exports the engine>`. The endpoint refuses to serve until the current schema and rules are migrated.

## What's inside

- `createRules`, `rules`, `definePermissions`: typed permission rules. See [Permissions](https://clientdblib.vercel.app/docs/server/permissions).
- `createEngine`: the sync engine. See [Engine](https://clientdblib.vercel.app/docs/server/engine).
- `clientdbHandler` (`@clientdb/server/next`), `createFetchHandler` and `createSyncServer`: the endpoint for Next.js, any fetch-style runtime, or a Node.js server with WebSocket push. See [HTTP](https://clientdblib.vercel.app/docs/transports/http) and [WebSocket](https://clientdblib.vercel.app/docs/transports/websocket).
- `testEngine` (`@clientdb/server/testing`): an engine on a real Postgres for end-to-end permission tests. See [Testing](https://clientdblib.vercel.app/docs/guides/testing).
- The `clientdb` command: `clientdb migrate`.

Full documentation: [clientdblib.vercel.app/docs](https://clientdblib.vercel.app/docs).

## License

FSL-1.1-ALv2 (the Functional Source License): you can use it for any purpose, such as running the backend of your own apps, except offering it to others as a competing product or service. Each version becomes Apache-2.0 two years after its release. See [LICENSE](LICENSE) and the [overview of clientdb's licenses](../../LICENSE.md).
