---
"@clientdb/core": patch
"@clientdb/client": patch
"@clientdb/server": patch
---

Faster access changes. The client evaluates the access plan incrementally: a change re-evaluates only the rows it can reach (the changed rows, rows naming a gained or lost token, and their children through edges), with the same result as a full evaluation. A token item returns only what the token newly grants (`alsoGained` names the other tokens gained in the same batch). Fixes quadratic list building in revalidation answers, the drain and retention, and `count` / `isEmpty` of unobserved queries no longer build the result. On the issues benchmark (25,000 issues): promote 108 → 68 ms, demote 54 → 33 ms, hide → move-out 14 → 4 ms.

Evaluation now upgrades a row first found pending once a term passes, whatever the order rows are visited in (TypeScript, Swift and the simulator).
