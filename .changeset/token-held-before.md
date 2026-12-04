---
"@clientdb/core": patch
"@clientdb/client": patch
"@clientdb/server": patch
---

A token item names the tokens the client held before the gain (`heldBefore`) instead of the others gained with it: the server leaves out only what those tokens (the ones the viewer still has) granted. Leaving out what the viewer's other current tokens grant missed rows when a session had gained a claim the client didn't know of yet.
