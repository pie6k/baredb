---
"@clientdb/prisma": patch
---

`models.<Model>.unique` in `fromPrisma` now type-checks. It used to be accepted at runtime but refused by the types (TS2322).

- Each key's fields are checked against the model's scalar fields. A relation field or a typo is refused on that element: `Upload has no scalar field "linkKey"`.
- The unknown-option message now lists `unique` among the model options.
