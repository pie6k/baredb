# @clientdb/mobx

MobX integration for [clientdb](https://clientdb.com). With one option, every entity, relation and query becomes MobX-observable, so you keep writing the stores, computed values and `observer` components you already know.

## Install

```bash
npm install @clientdb/client @clientdb/mobx mobx
```

`mobx` is a peer dependency.

## Example

```tsx
// src/app/Progress.tsx
import { makeAutoObservable } from "mobx";
import { observer } from "mobx-react-lite";
import { createDatabaseClient } from "@clientdb/client";
import { mobxReactivity } from "@clientdb/mobx";
import type { Project } from "@/sync/db";
import { schema } from "@/sync/schema";

export const db = createDatabaseClient({ schema, reactivity: mobxReactivity() });

class ProjectStats {
  constructor(private project: Project) {
    makeAutoObservable(this);
  }

  // a normal MobX computed, over clientdb data
  get progress() {
    const { todos } = this.project;
    return todos.count ? todos.where({ done: true }).count / todos.count : 0;
  }
}

export const Progress = observer(({ stats }: { stats: ProjectStats }) => {
  return <progress value={stats.progress} />;
});
```

See [Reactivity](https://clientdb.com/docs/client/reactivity). Full documentation: [clientdb.com/docs](https://clientdb.com/docs).

## License

Apache-2.0. See [LICENSE](LICENSE).
