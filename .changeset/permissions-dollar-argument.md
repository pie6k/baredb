---
"@clientdb/server": minor
---

**Breaking:** permission rules can live in one file per model with nothing shared to import. `createRules` and its module-level `$` are gone; every rule receives `$` as an argument instead.

- `defineModelRules(schema, "todo", { read: (todo, $) => …, create: { when: (todo, $) => …, enforce: ($) => ({ authorId: $.viewer.id }) } })` replaces `rules("todo", …)`. `when`, `fields` rules and `read` all get `(row, $)`; `enforce` takes `($) => ({ … })` or, without the viewer, a plain object.
- `defineRule(schema, "team", (team, $) => …, { name: "team.member" })` replaces `rules.fn`; call it from rules as `isMember(todo.team)`.
- `definePermissions(schema, [todoRules, teamRules, …], { groups, strict })` takes the schema first. Explicit groups moved from `createRules(schema, { groups })` to its `groups` option. It throws on a model ruled twice, on a synced model without rules (owned children still inherit their owner's read rule), on rule sets or conditions built from another schema, and on a `$.group` name it doesn't define.

`createRules` and the old `definePermissions([...])` signature throw errors that name the new functions.
