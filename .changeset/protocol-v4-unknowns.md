---
"@clientdb/core": minor
"@clientdb/server": minor
"@clientdb/client": minor
---

Protocol 4: what a peer does with what it doesn't know is part of the spec, so additive changes need no version bump.

- Unknown fields are ignored.
- An action of an unknown type is dropped, and the client revalidates everything it holds.
- A message of an unknown type, or an error of an unknown code, means the peer speaks another version: the client stops as outdated (`ProtocolMismatch`), and the server answers an unknown WebSocket message with a `ProtocolMismatch` error and close code 4409.
- `spec/hashes.json` (replacing `spec/schema-ids.json`) lists schema ids, interest hashes, row encodings and revalidation digests; the TypeScript and Swift tests check every one.
