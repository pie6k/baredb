---
"@clientdb/schema": minor
---

`archivable` is now a boolean: `model("issue", { … }, { archivable: true })`. The `retain` setting is gone: it was required but nothing read it (there is no purge job), so a value like `"30d"` silently kept archived rows forever. An object value now throws. The schema IR writes `"archivable": true | false`; the Swift client still reads the old object form. `ArchivableOptions` is no longer exported.
