# @clientdb/client

The database on the device, for [clientdb](https://clientdblib.vercel.app). It downloads every row the user may see once, keeps it on the device, and keeps it in sync. Reading is a plain function call, with no fetching and no loading state, and a change shows on screen immediately and is saved in the background.

It works offline (changes wait in a queue on the device), takes live updates from the server, and has undo built in.

## Install

The packages aren't on npm yet. Add the clientdb repository to your monorepo and depend on the package from source ([installation](https://clientdblib.vercel.app/docs/installation)):

```json
{
  "dependencies": {
    "@clientdb/client": "workspace:*"
  }
}
```

## Example

```ts
// src/sync/db.ts
"use client";
import { createDatabaseClient, indexedDb, type EntityOf } from "@clientdb/client";
import { schema, type Schema } from "./schema";

// Talks to /api/sync, the endpoint from @clientdb/server. Who the user is comes from the server.
export const db = createDatabaseClient({
  schema,
  storage: indexedDb(), // keeps the data on the device
});

export type Todo = EntityOf<Schema, "todo">;
```

```ts
// src/app/actions.ts
import { db } from "@/sync/db";

const todos = db.todo.where({ projectId, done: false }).orderBy("createdAt").all; // no await

const todo = db.todo.get(todoId)!;
todo.update({ done: true }); // on screen now, saved in the background

db.$transaction(() => {      // several changes, saved together
  db.todo.create({ projectId, authorId: db.$viewerId!, title: "Write release notes" });
  todo.update({ title: "Ship v2" });
});

db.$undo();
```

Everything is reactive: use [`@clientdb/react`](../react) or [`@clientdb/mobx`](../mobx), or `computed()` and `effect()` from this package without a UI library.

## What's inside

- `createDatabaseClient`: queries, relations, writes, transactions, undo and drafts. See [Queries](https://clientdblib.vercel.app/docs/client/queries) and [Writes](https://clientdblib.vercel.app/docs/client/mutations).
- `indexedDb()`: storage in the browser; several tabs share one connection. See [Storage](https://clientdblib.vercel.app/docs/storage).
- `Model(schema, "todo")`: a base class to extend models with your own methods and getters.
- `createTestClient` (`@clientdb/client/testing`): a client wired to an in-memory server, for tests. See [Testing](https://clientdblib.vercel.app/docs/guides/testing).

Full documentation: [clientdblib.vercel.app/docs](https://clientdblib.vercel.app/docs).

## License

Apache-2.0. See [LICENSE](LICENSE).
