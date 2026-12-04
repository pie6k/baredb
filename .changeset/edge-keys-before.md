---
"@clientdb/server": patch
---

A child's change is routed through its parent as the parent was before any of its committed changes still waiting to be logged, as well as now. A child deleted just before its parent moved or was deleted (committed first, logged later) no longer misses the clients that read it through the parent, which could keep the deleted child once they read the parent another way.
