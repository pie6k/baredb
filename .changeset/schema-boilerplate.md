---
"@clientdb/schema": minor
---

Less to restate in a TypeScript schema: every model gets `id: t.id()` without declaring it (declaring it still works), and `belongsTo` names the relation after a foreign key named `…Id` when `as` is left out (`belongsTo(issue, "teamId", team, { inverse: "issues" })` is `issue.team`). Other foreign keys still need `as`, as a type error and at runtime.
