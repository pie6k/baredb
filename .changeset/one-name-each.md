---
"@clientdb/server": minor
"@clientdb/client": minor
---

One name for each thing: the permission helpers `$.all` and `$.any` are removed in favour of `$.and` and `$.or` (they were documented as "same as"), and `Collection.findById(id)` (which returned `null`) is now `get(id)` returning `undefined`, the same name and convention as `db.issue.get(id)`.
