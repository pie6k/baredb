---
"@clientdb/core": minor
"@clientdb/client": minor
"@clientdb/server": minor
"@clientdb/prisma": minor
---

Fixes for what the Screen Studio admin dashboard ran into.

**New**

- `where` takes `or`: alternatives of which at least one must hold, next to the field conditions that all must. It works in server queries, for example "name or email contains": `db.user.query({ where: { or: [{ name: { contains: text, mode: "insensitive" } }, { email: { contains: text, mode: "insensitive" } }] }, limit: 50 })`. It works the same in local reads. Each condition inside the alternatives must be allowed by the model's `query.fields`. The protocol's `QueryRequest.where` takes `{ or: [[…], […]] }` clauses. Swift: `.or([…], […])`.
- A named rule (`defineRule(…, { name })`, `$.named`) may reach the viewer in several ways, such as an owner column or a membership. Each way gets its own group, `name#1`, `name#2`, …, numbered by the shape of the path. A name that covers one way keeps its name.

**Fixes**

- `where({ id })` on a lazy model loads that row instead of the whole model. Before, it fetched every row the session could read. Swift: `where(\.id == …)`.
- `clientdb migrate <module>` loads app modules that use the path aliases of their nearest `tsconfig.json`, or extensionless imports. It loads them through tsx, which `@clientdb/server` now depends on.
- `clientdb migrate --dry-run` works on a database clientdb never ran on, including one whose clientdb tables an app migration created empty.
- `fromPrisma` refuses implicit many-to-many relations instead of dropping them silently. The error explains both ways out: make the join table an explicit model to sync it, or `omit` either list field to leave the relation out. `omit` takes those list fields, and only those relations.

**Breaking**

- `QueryRequest.where` is a list of `QueryClause`s (a condition, or `{ or }`). Swift: `QueryRequest(clauses:)`, and `QuerySpec.clauses` replaces `conditions`. `Predicate.condition` is now `Predicate.clause`.
