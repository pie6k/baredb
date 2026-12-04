---
"@clientdb/client": patch
---

Tabs whose local data is gone load again without waiting for another tab.

- A tab with no stored data (first visit, IndexedDB deleted or cleared) downloads its own and is ready once that download is complete. Before, a tab that wasn't the leader counted itself ready only once the leader reported a successful sync, and a leader in a background tab (which browsers throttle to about one timer a minute, or freeze) could keep it loading indefinitely.
- That download retries with backoff when it fails, as the leader's does.
- A bootstrap or pull whose response ends before the server's `end` marker (a dropped connection, a proxy cutting the stream) fails and is retried; before, what had arrived was taken as complete.
- A tab taking over as the leader starts syncing even when writing its data to storage fails; it then runs without storage instead of never connecting.
