---
"@clientdb/server": patch
---

The permission helpers on `$` (`and`, `or`, `not`, `anyOf`, `named`, `canRead`, `group`) are declared as readonly function properties instead of methods. Rules can destructure them, `(tag, { or, and, viewer }) => …`, without `@typescript-eslint/unbound-method` errors. Nothing changes at runtime.
