---
"@clientdb/prisma": patch
---

`fromPrisma` accepts `models.<Model>.relations.<relation>.mayBeUnreadable: true` at runtime (it threw `unknown option "mayBeUnreadable"`, although the types and the rest of the code supported it). The runtime option lists are now checked against the option types, so they can't drift apart again.
