---
"@clientdb/core": patch
"@clientdb/client": patch
"@clientdb/server": patch
---

Cheaper polls. A pull starts with one query (served plan, head, the client's position and the oldest logged one) instead of four, and serves the viewer's stored tokens from memory while no tokens action for them was published since they were read. A pull's `meta` no longer carries `tokens` (`MetaMessage.tokens` is optional): changes to the client's `knownTokens` arrive as `tokens` actions, as before. 5,000 clients polling every 5 s: server CPU 76% → 57%; 10,000: 102% → 78%.
