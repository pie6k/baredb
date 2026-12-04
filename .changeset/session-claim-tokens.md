---
"@clientdb/core": patch
"@clientdb/client": patch
"@clientdb/prisma": patch
"@clientdb/server": patch
---

A client no longer revalidates forever when its session loses (or gains) a claim between requests, for example when an email leaves an admin allowlist while a socket's session still has the claim. An answer that isn't stale now removes tokens it lacks whatever the stream position (a claim change has no log entry, so the difference is the session's; tokens it adds still come with the stream), and answers to requests sent before the client's tokens last changed are asked again (`replica.requestGeneration`, which shells pass to `finishLoad` as `askedAt`, replaces `fullRevalidations`). Before, a lazy client holding a claim the answers lacked asked again after every answer while the stream was ahead of them, and `$sync()` never settled.

The `@clientdb/prisma` BigInt and id notices and the server's `DATABASE_URL` notice go to stderr.
