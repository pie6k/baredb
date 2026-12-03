---
"@clientdb/server": minor
---

Permission rules: `$.canRead(row, { except })` is removed (a parent's read rule is always used whole; write the branches you allow explicitly). Rules that reach the viewer through a membership the viewer shares (`user.memberships.some((m) => isMember(m.team))`, teammates) and `row.parent.field.is($.viewer.id)` without `$.canRead(row.parent)` now compile to viewer-side kinds instead of failing.
