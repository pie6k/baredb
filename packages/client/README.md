# @clientdb/client

The database on the device, for [clientdb](https://clientdb.com). It downloads every row the user may see once, keeps it on the device, and keeps it in sync. Reading is a plain function call, with no fetching and no loading state, and a change shows on screen immediately and is saved in the background.

It works offline (changes wait in a queue on the device), takes live updates from the server, and has undo built in.

## Install

```bash
npm install @clientdb/client
```

## Example

```ts
// src/sync/db.ts
"use client";
import { createDatabaseClient, indexedDb, type EntitiesOf } from "@clientdb/client";
import { schema, type Schema } from "./schema";

// Talks to /api/sync, the endpoint from @clientdb/server. Who the user is comes from the server.
export const db = createDatabaseClient({
  schema,
  storage: indexedDb(), // keeps the data on the device
});

export type DB = EntitiesOf<Schema>;
export type Todo = DB["Todo"];
```

```ts
// src/app/actions.ts
import { db } from "@/sync/db";

export function openTodos(projectId: string) {
  return db.todo.where({ projectId, done: false }).orderBy("createdAt").all; // no await
}

export function completeTodo(todoId: string) {
  const todo = db.todo.get(todoId)!;
  todo.update({ done: true }); // on screen now, saved in the background
}

export function shipRelease(todoId: string) {
  const todo = db.todo.get(todoId)!;
  db.$transaction(() => {
    // several changes, saved together
    db.todo.create({ projectId: todo.projectId, authorId: db.$viewerId!, title: "Write release notes" });
    todo.update({ title: "Ship v2" });
  });
}

export function undoLastChange() {
  db.$undo();
}
```

Everything is reactive: use [`@clientdb/react`](../react) or [`@clientdb/mobx`](../mobx), or `db.$computed()` and `db.$effect()` without a UI library.

## What's inside

- `createDatabaseClient`: queries, relations, writes, transactions, undo and drafts. See [Queries](https://clientdb.com/docs/client/queries) and [Writes](https://clientdb.com/docs/client/mutations).
- `indexedDb()`: storage in the browser; several tabs share one connection. See [Storage](https://clientdb.com/docs/storage).
- `Model(schema, "todo")`: a base class to extend models with your own methods and getters.
- `db.$viewerId` and `db.$viewer`: the signed-in user, as the server verified them; `db.$session.claim(…)` reads a claim.
- `db.$version` and `onReloadRequired`: open tabs keep working through deploys that only add models, and offer a reload when a model they use changed. See [Migrations](https://clientdb.com/docs/server/migrations#deploys-and-open-tabs).
- `createTestClient` (`@clientdb/client/testing`): a client wired to an in-memory server, for tests. See [Testing](https://clientdb.com/docs/guides/testing).

Full documentation: [clientdb.com/docs](https://clientdb.com/docs).

## License

Apache-2.0. See [LICENSE](LICENSE).
