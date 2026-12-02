---
"@clientdb/schema": minor
---

`load: "onDemand"` is removed: it behaved exactly like `load: "lazy"`, which stays. The load strategies are now `"eager:critical"`, `"eager"` (default), `"lazy"` and `"partial"`. Using `"onDemand"` throws with the replacement; the Swift client reads it as `lazy` in older schema files.
