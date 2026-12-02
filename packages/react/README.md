# @clientdb/react

React bindings for [clientdb](https://clientdblib.vercel.app). The data is already on the device, so components read it directly and re-render when what they read changes.

## Install

The packages aren't on npm yet. Add the clientdb repository to your monorepo and depend on the package from source ([installation](https://clientdblib.vercel.app/docs/installation)):

```json
{
  "dependencies": {
    "@clientdb/client": "workspace:*",
    "@clientdb/react": "workspace:*"
  }
}
```

## Example

```tsx
// src/app/Todos.tsx
import { live, useLive } from "@clientdb/react";
import { db, type Todo } from "@/sync/db";

// useLive() re-renders the component when the value it returns changes
export function Todos({ projectId }: { projectId: string }) {
  const todos = useLive(() => db.todo.where({ projectId }).orderBy("createdAt").all);
  return <ul>{todos.map((todo) => <TodoRow key={todo.id} todo={todo} />)}</ul>;
}

// live() re-renders the component when anything it read changes
const TodoRow = live(({ todo }: { todo: Todo }) => (
  <li>
    <input type="checkbox" checked={todo.done} onChange={() => todo.update({ done: !todo.done })} />
    {todo.title}
  </li>
));
```

## What's inside

- `live(component)`: tracks every field and relation the component reads.
- `useLive(() => value)`: re-renders when the returned value changes.
- `DatabaseProvider` and `useDatabase()`: shows a fallback until the data is ready.
- `useTransactionErrors(listener)`: tells the user when the server refused a change.

See [Reactivity](https://clientdblib.vercel.app/docs/client/reactivity). Full documentation: [clientdblib.vercel.app/docs](https://clientdblib.vercel.app/docs).

## License

Apache-2.0. See [LICENSE](LICENSE).
