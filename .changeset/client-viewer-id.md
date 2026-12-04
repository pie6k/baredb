---
"@clientdb/client": patch
---

`db.$viewerId` is the signed-in viewer's id, as the server verified it (null when anonymous or not known yet). It's available before their row loads, for creator columns that rules `enforce`: `db.tag.create({ …, createdByUserId: db.$viewerId! })`. It pairs with `db.$viewer`, the viewer's row.

Breaking: `db.$session.viewerId` is removed, so there's one way to read the id. `db.$session` keeps `claims`, `readOnly` and `hasClaim`.
