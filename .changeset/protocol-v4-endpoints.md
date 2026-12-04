---
"@clientdb/core": minor
"@clientdb/server": minor
"@clientdb/client": minor
---

Protocol 4: `POST /push` and `GET /partial` are gone.

- Writes go up in a pull's `transactions` (the client always sent them there) or on the WebSocket. `PushRequestBody` is no longer exported. `engine.push()` stays for server code.
- Lazy loads are `POST /partial { loads }` only.
- Any other route or method answers 404 `NotFound`.
