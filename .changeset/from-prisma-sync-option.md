---
"@clientdb/prisma": patch
---

`fromPrisma` says which models sync one way or the other.

- **Choosing models:** `sync: [...]` lists the models that sync, and no others (plus `serverOnly` ones). Without it, every model syncs but those in `exclude` and the auth models. `syncAuthModels` opts auth models in, replacing `include`, which only ever opted them in.
- **Loud failures:** contradictory settings fail in types and at startup. That covers `sync` with `exclude` or `syncAuthModels`, an empty `sync`, a model in both `sync` and `serverOnly`, and options for a model that doesn't sync. An `include` option fails and names its replacements.
- **clientdb's own tables:** models whose name starts with `Clientdb` or whose table is `clientdb_*` (an earlier version's leftovers) are never app models. Types and runtime agree: they never sync, whatever their ids, and naming them in an option is an error.
