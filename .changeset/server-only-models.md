---
"@clientdb/schema": minor
"@clientdb/server": minor
"@clientdb/client": minor
"@clientdb/prisma": minor
---

One way to keep a model on the server: `model("auditLog", { … }, { serverOnly: true })`, or `fromPrisma(models, { serverOnly: ["AuditLog"] })`. A server-only model needs no rules, clients can't write it, and it and its relations are left out of client types, accessors and generated Swift code; rules can still read it.

Removed, with errors that name the replacement:

- `load: "local"`. It was documented as "never synced", but the server accepted and fanned out its writes, required rules for it, and its collections reported `complete` without loading the server's rows.
- `sync: false` on models (now `serverOnly: true`).
- `rules("model", "server-only")` (mark the model `serverOnly` in the schema; rules for a server-only model now throw).

The schema IR writes `serverOnly` instead of `sync`; the Swift client still reads `"sync": false`.
