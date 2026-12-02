---
"@clientdb/schema": minor
"@clientdb/server": minor
"@clientdb/prisma": minor
---

Owned children now inherit their parent's read access, as documented: an `owned: true` child without a read rule is readable exactly when its parent is (`parent.canRead()`), and strict mode no longer asks for a rule for it. Its writes still need rules; an explicit `read` rule still wins.

`owned: { inheritAccess: false }` is removed (it only switched off a set-based re-tagging optimization; give the child its own read rule instead), and so is `inheritAccess` on relation metadata and in the schema IR. The engine's `bulkInherit` option is now internal.
