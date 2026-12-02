# @clientdb/mobx

MobX integration for [clientdb](https://clientdblib.vercel.app). With one option, every entity, relation and query becomes MobX-observable, so you keep writing the stores, computed values and `observer` components you already know.

## Install

The packages aren't on npm yet. Add the clientdb repository to your monorepo and depend on the package from source ([installation](https://clientdblib.vercel.app/docs/installation)). `mobx` is a peer dependency:

```json
{
  "dependencies": {
    "@clientdb/client": "workspace:*",
    "@clientdb/mobx": "workspace:*",
    "mobx": "^6"
  }
}
```

## Example

```tsx
// src/app/Progress.tsx
import * as mobx from "mobx";
import { makeAutoObservable } from "mobx";
import { observer } from "mobx-react-lite";
import { createDatabaseClient } from "@clientdb/client";
import { mobxReactivity } from "@clientdb/mobx";
import type { Project } from "@/sync/db";
import { schema } from "@/sync/schema";

export const db = createDatabaseClient({ schema, reactivity: mobxReactivity(mobx) });

class ProjectStats {
  constructor(private project: Project) {
    makeAutoObservable(this);
  }

  get progress() { // a normal MobX computed, over clientdb data
    const { todos } = this.project;
    return todos.count ? todos.where({ done: true }).count / todos.count : 0;
  }
}

export const Progress = observer(({ stats }: { stats: ProjectStats }) => <progress value={stats.progress} />);
```

See [Reactivity](https://clientdblib.vercel.app/docs/client/reactivity). Full documentation: [clientdblib.vercel.app/docs](https://clientdblib.vercel.app/docs).

## License

Apache-2.0. See [LICENSE](LICENSE).
