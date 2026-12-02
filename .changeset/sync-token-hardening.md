---
"@clientdb/server": minor
---

Safer token and error defaults:

- Sync tokens carry `aud: "clientdb-sync"`, and the handlers accept a bearer token as a sync token only with that audience, so another HS256 token signed with the same secret (another app's, or staging's) isn't one. New exports: `verifySyncToken`, `SYNC_TOKEN_AUDIENCE`.
- `verifyJwt` and `verifyJwtToken` refuse tokens without an expiry (`exp`), which would otherwise never expire.
- `verifyJwt({ jwks })` warns in development when no `audience` is set: without one, tokens your auth provider issued for your other apps are accepted.
- In production, a failed request answers `{ error: "internal error" }` instead of the error message (database errors name tables and constraints); the details are still logged.
