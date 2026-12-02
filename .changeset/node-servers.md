---
"@clientdb/server": minor
---

Plain Node.js servers: `createSyncServer` now plugs into Express and Connect (`syncServer.middleware`), Fastify (`app.register(syncServer.fastify)`) and Hono or Bun (`syncServer.fetch`), and `syncServer.attachWebSocket(server)` adds the realtime socket to a server you created. New `cors` and `bodyLimit` options (default 16 MiB) on `createSyncServer`, `createFetchHandler` and the Next.js handler. `syncServer.close()` now returns a promise: it closes sockets with code 1001, refuses new ones and stops the sequencer it started. A throwing `viewer` now answers 500 instead of hanging the request (and crashing the process with an unhandled rejection), `attach` leaves other listeners' WebSocket upgrades alone, and malformed JSON bodies answer 400. The `viewer` callback of `createSyncServer` also gets the Node request as `raw`.
