---
"@clientdb/server": minor
---

`createEngine({ permissions })` takes its schema from the permissions (`createRules(schema)` already names it), so `schema` is optional. When it's passed and isn't the permissions' schema, `createEngine` throws instead of compiling access for one schema and storing rows for another. `EngineOptions.permissions` is now typed `Permissions<S>`. Docs drop the redundant `schema` and, where `DATABASE_URL` is the default anyway, `database`.
