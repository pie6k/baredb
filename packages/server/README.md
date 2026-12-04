# @clientdb/server

The server half of [clientdb](https://clientdb.com): permission rules, the sync engine, and the one endpoint every device talks to. It runs inside your Next.js app or any Node.js server, on the Postgres you already use.

A small rules file per model says who can see and change what. Every read and every write, from every device, goes through those rules, and each device only ever receives the rows its user may see.

## Install

```bash
npm install @clientdb/server
```

## Example

The rules for todos in a small app with projects, members and todos. Every rule gets the row and `$`, the permission helpers, with `$.viewer` as the signed-in user:

```ts
// src/sync/permissions/todo.ts
import { defineModelRules, defineRule } from "@clientdb/server";
import { schema } from "../schema";

const isMember = defineRule(schema, "project", (project, $) => {
  return project.members.some((member) => {
    return member.userId.is($.viewer.id);
  });
});

export const todoRules = defineModelRules(schema, "todo", {
  read: (todo, $) => {
    return $.anyOf({
      shared: [todo.isPrivate.is(false), isMember(todo.project)],
      author: todo.authorId.is($.viewer.id),
    });
  },
  create: {
    when: (todo) => {
      return isMember(todo.project);
    },
    enforce: ($) => ({ authorId: $.viewer.id }), // must equal the signed-in user, or the write is rejected
  },
  update: {
    when: (todo) => {
      return isMember(todo.project);
    },
    fields: ["title", "done"],
  },
});
```

Each model has a file like this one. `definePermissions` combines them:

```ts
// src/sync/permissions/index.ts
import { definePermissions } from "@clientdb/server";
import { schema } from "../schema";
import { projectRules } from "./project";
import { todoRules } from "./todo";
import { userRules } from "./user";

export const permissions = definePermissions(schema, [userRules, projectRules, todoRules]);
```

One route serves every read and write, for every model:

```ts
// src/app/api/sync/[...path]/route.ts
import { createEngine } from "@clientdb/server";
import { clientdbHandler } from "@clientdb/server/next";
import { getSession } from "@/lib/auth"; // your auth, e.g. Better Auth
import { permissions } from "@/sync/permissions";

const engine = createEngine({ permissions });

export const { GET, POST } = clientdbHandler(engine, {
  // Who is asking: the signed-in user, or null
  session: async (request) => {
    const session = await getSession(request);
    if (!session) {
      return null;
    }
    return { viewer: session.userId };
  },
});
```

On a plain Node.js server, `createSyncServer` adds the realtime WebSocket and plugs into node:http (`attach`), Express (`middleware`), Fastify (`fastify`) or Hono (`fetch`). See [Node.js servers](https://clientdb.com/docs/transports/node).

There is no setup step: on its first request the engine creates its own Postgres schema, `clientdb`, and the triggers that pick up writes your server makes with Prisma or SQL (`setup: "auto"`). Rather ship that DDL as a migration of your own? `npx clientdb setup <module that exports the engine> --print-sql` prints it, and `setup: "verify"` checks it. Once a release is live, `npx clientdb migrate <module>` applies versioned data migrations and prunes the sync log and old archived rows when the engine sets `retention: { log: "30d", archived: "90d" }` (`--dry-run` prints what it would do). See [Migrations](https://clientdb.com/docs/server/migrations#when-setup-runs).

## What's inside

- `defineModelRules`, `defineRule`, `definePermissions`: typed permission rules. See [Permissions](https://clientdb.com/docs/server/permissions).
- `createEngine`: the sync engine, with `hooks` for rejected writes and removed access, `retention`, `prune()` and `systemWrite()`. `transaction` and `beforeCommit` run your own server logic in a device's transaction (`$.afterCommit` for email and other calls once it committed), and `messages: defineMessages(schema, …)` words refusals for your users; `TransactionRejected` refuses with your own message. See [Engine](https://clientdb.com/docs/server/engine).
- `declareClaim`, from `@clientdb/schema`: facts the session callback sets, such as an active staff login (`claims: [staffClaim(isStaff)]`), read in rules with `$.claim(staffClaim)`. See [Claims](https://clientdb.com/docs/server/permissions#claims-values-the-session-callback-sets).
- `clientdbHandler` (`@clientdb/server/next`), `createFetchHandler` and `createSyncServer`: the endpoint for Next.js, any fetch-style runtime, or a Node.js server with WebSocket push. Each takes `onError` for failures on the server's side. See [HTTP](https://clientdb.com/docs/transports/http) and [WebSocket](https://clientdb.com/docs/transports/websocket).
- `testEngine` (`@clientdb/server/testing`): an engine on a real Postgres for end-to-end permission tests. See [Testing](https://clientdb.com/docs/guides/testing).
- The `clientdb` command: `clientdb setup [--print-sql]` and `clientdb migrate [--dry-run]`.

Full documentation: [clientdb.com/docs](https://clientdb.com/docs).

## License

FSL-1.1-ALv2 (the Functional Source License): you can use it for any purpose, such as running the backend of your own apps, except offering it to others as a competing product or service. Each version becomes Apache-2.0 two years after its release. See [LICENSE](LICENSE) and the [overview of clientdb's licenses](../../LICENSE.md).
