---
"@clientdb/schema": minor
"@clientdb/core": minor
"@clientdb/server": minor
"@clientdb/client": minor
"@clientdb/prisma": minor
---

Claims are declared values, not a record on the schema. Breaking.

- Declare each claim once, in a file the server and the client both import: `declareClaim("staff")` is yes or no, `declareClaim("currentTeam").uuid()` holds a UUID, `.string()` any text. The name is the claim's id on the wire and in tokens.
- The session callback sets a value by calling the claim: `claims: [staffClaim(isStaff), currentTeamClaim(teamId)]`. Each call is typed by the claim's kind, and a UUID claim refuses a value that isn't one. A claim left out is `false` or `null`.
- Rules read claims with `$.claim(…)`: `$.claim(staffClaim)` is a condition, and `tag.teamId.is($.claim(currentTeamClaim))` compares a column (or a membership row inside `some()`) with the claim's value. `enforce: ($) => ({ teamId: $.claim(currentTeamClaim) })` works too.
- The engine learns claims from the rules that read them. Two claims of one name with different kinds are refused, and so is a session setting a claim whose kind differs from the one the rules read.
- Clients read `db.$session.claim(currentTeamClaim)`, typed by its kind. Swift: `let currentTeamClaim = Claim("currentTeam").uuid()` and `db.session.claim(currentTeamClaim)`.

Breaking, from 0.7.0: the `claims` option of `createSchema` and `fromPrisma`, the `claim.*` builders, `$.claims.<name>`, `claims: { name: value }` in sessions, `db.$session.claims` and Swift's `isGranted`, `value(of:)` and `values(of:)` are removed. `claim.idOf`, `idsOf`, `strings` and list values are gone: use `.uuid()` or `.string()`. The protocol's session `claims` map is unchanged, except that a value is never a list.
