---
"@clientdb/core": minor
"@clientdb/server": minor
"@clientdb/client": minor
---

Protocol 4: one error shape, and WebSocket close codes that mirror HTTP statuses.

- Every refusal is `{ type: "error", code, message }` (plus `permission` for `NotAllowed`), on HTTP, in streams, on the WebSocket and on refused upgrades. Bodies too large or not JSON, unknown routes and server failures no longer answer `{ error }`.
- New codes: `BadRequest` (400, also 413 and 415), `NotFound` (404, unknown endpoints and methods) and `Internal` (500). Malformed requests that were `Validation` are `BadRequest` (`Validation` stays a rejection code for transactions); the WebSocket's `BadMessage` is `BadRequest` too. `ERROR_STATUS` maps each code to its status.
- Close codes are 4000 + the HTTP status of the error: 4401 `Unauthorized`, 4403 `NotAllowed`, 4409 `ProtocolMismatch` (an old client's `hello` now closes with it), 4412 `SchemaUnknown`. Plus 4205 after `revalidate` or `reset`, and 4300 when the client's requests resolve another session than its socket's (was 4409). `CLOSE_CODES` names them; the client decides by the code alone.
- A pull that carries transactions now reads its first line before answering, so a database failure while applying them is a 503 `Unavailable` rather than a stream that breaks after 200.
