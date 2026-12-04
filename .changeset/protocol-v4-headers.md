---
"@clientdb/core": minor
"@clientdb/server": minor
"@clientdb/client": minor
---

Protocol 4: requests describe the client in headers named after the WebSocket `hello`'s fields.

- Every HTTP request sends `ClientDB-Protocol: 4`; `ClientDB-Schema` and `ClientDB-Client-Id` go on every request but `/token` and `/schema`, and `ClientDB-Plan-Hash` once the client holds an access plan. A request without the protocol header, or naming another version, gets 409 `ProtocolMismatch`; one without the schema or client id, 400 `BadRequest`.
- Bodies carry only what the request asks: `protocol`, `clientId` and `planHash` are gone from pull, partial, revalidate and force-sync bodies, and `planHash` from the bootstrap query. Every request now names the client, so a request whose session differs from its open socket's always closes that socket.
- `clientHeaders({ schema, clientId, planHash })` from `@clientdb/core` builds the headers for custom clients and tests; CORS preflights allow them.
- Breaking: a client of another protocol version gets one `ProtocolMismatch` and must reload. There is no compatibility shim.
