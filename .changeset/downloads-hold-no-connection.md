---
"@clientdb/server": patch
---

Slow or abandoned downloads can't exhaust the connection pool.

- A first download reads each page in a short transaction of its own and returns the connection before sending the page.
- A pull commits before it sends anything.
- A device that reads slowly, or vanishes without closing, holds no connection and no open transaction. Before, three such devices froze every other request on a pool of three.
- A streamed response whose device takes nothing for 60 seconds is ended (`downloadIdleTimeoutMs`).
- The Node server no longer adds a `close` listener every time it waits for a slow socket, which logged `MaxListenersExceededWarning`.
