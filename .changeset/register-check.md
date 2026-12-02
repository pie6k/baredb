---
"@clientdb/client": patch
---

`createDatabaseClient` (and `createTestClient`) report a type error when the classes in `Register["models"]` and in the `models` option differ. Relations return `Register`'s classes while `db.<model>` returns the option's, so a class listed in only one of them used to type-check and then fail at runtime (a relation typed as `Todo` returning a plain entity without `todo.toggle()`). New export: `RegisterCheck`.
