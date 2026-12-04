---
"@clientdb/server": patch
---

`clientdb --help` says when to run `migrate` and `setup` as the deploy docs do: once the new release serves (the default `setup: "auto"` sets up on the first request), never in a build while the old release serves. It said to run `migrate` in the deploy step.
