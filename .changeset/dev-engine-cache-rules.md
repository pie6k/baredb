---
"@clientdb/server": patch
---

In development, `createEngine` now replaces its cached engine when any rule changes (write rules, `update.fields`, `enforce`, `validate`, explicit groups), when mutators, migrations or engine settings change, not only when read rules do. `Permissions` exposes the `fingerprint` it uses.
