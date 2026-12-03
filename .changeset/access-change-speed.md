---
"@clientdb/core": patch
"@clientdb/client": patch
"@clientdb/server": patch
---

Faster access changes. The client evaluates the access plan incrementally: a change re-evaluates only the rows it can reach (the changed rows, rows naming a gained or lost token, and their children through edges), with the same result as a full evaluation. A token item returns only what the token newly grants (`alsoGained` names the other tokens gained in the same batch). Fixes quadratic list building in revalidation answers, the drain and retention, and `count` / `isEmpty` of unobserved queries no longer build the result. On the issues benchmark (25,000 issues): promote 108 → 50 ms, demote 54 → 20 ms, hide → move-out 14 → 4 ms (0.5.0: 52, 19, 3.9).

Evaluation now upgrades a row first found pending once a term passes, whatever the order rows are visited in (TypeScript, Swift and the simulator).

`db.<model>.count` and `isEmpty` of a whole model (no `where`) are O(1). The drain recomputes the viewers a change affects together (one lock, one write), and reads repeated while computing a viewer's tokens or checking a write's rules run once.
