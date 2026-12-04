---
"@clientdb/core": patch
"@clientdb/client": patch
---

A client no longer loops on `/partial` and `/revalidate` after its session loses a claim while nothing is being written. The pull that removed the claim ended at the position it started from, and the client waited for a later position before trusting any answer, so it asked again forever. Any position at or past the client's cursor now positions the token change. The Swift client has the same fix.
