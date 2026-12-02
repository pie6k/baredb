---
"@clientdb/server": patch
---

In development, the sync handlers warn once when `anonymous` and the rules disagree: read rules use `$.public` but signed-out requests get 401, or `anonymous: true` is set but no rule uses `$.public`.
