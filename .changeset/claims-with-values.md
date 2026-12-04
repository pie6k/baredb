---
"@clientdb/schema": patch
"@clientdb/core": patch
"@clientdb/server": patch
"@clientdb/client": patch
"@clientdb/prisma": patch
---

Claims can hold values, such as the team a host shows, and are declared in the schema.

- The schema declares each claim with its type: `createSchema(models, { claims: { staff: claim.boolean(), currentTeam: claim.idOf("team") } })` (also `fromPrisma(datamodel, { claims })`). `claim.string()`, `claim.strings()` and `claim.idsOf(model)` hold text or lists.
- The session callback sets them: `claims: { staff: isStaff, currentTeam: teamId }`, typed from the schema. A claim left out is `false`, `null` or `[]`.
- Rules read them explicitly: `$.claims.staff` is a condition, and `tag.teamId.is($.claims.currentTeam)` compares a column (or a membership row inside `some()`) with a claim's values. Nothing applies a claim on its own. `currentTeam` compares only with team ids, so `tag.name.is($.claims.currentTeam)` is a compile error. `enforce` takes claims too: `enforce: ($) => ({ teamId: $.claims.currentTeam })`.
- A claim is whatever the session callback sets, and grants exactly what the rules using it say: check it in the callback, or check membership in the same rule.
- Routing: a column compared with a claim names the token `claim:<name>|<value>`, routed like `user|<id>`. A membership compared with a claim gives its token only to sessions holding that value. When a claim changes on a live session, the device drops the old value's rows and receives the new value's.
- The client reads `db.$session.claims.currentTeam`, typed. Swift: `db.session.isGranted("staff")`, `value(of:)` and `values(of:)`.

Breaking: `declareClaim`, `$staff(…)` grants and `db.$session.hasClaim` are removed: declare claims in the schema, set them as `claims: { staff: true }`, and read `$.claims.staff` and `db.$session.claims.staff`. The protocol's session `claims` is now a map (`{ "staff": true, "currentTeam": "t1" }`).
