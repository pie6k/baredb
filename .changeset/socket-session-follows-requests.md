---
"@clientdb/core": patch
"@clientdb/client": patch
"@clientdb/server": patch
---

An open socket no longer keeps a session the client's credentials have moved on from, for example a cookie switched from an admin to a plain token for the same user.

- **Server:** reads, pulls and pushes name the client. When a request's session differs from that client's open socket's session, the server stops routing to the socket and closes it with code 4409. The client reconnects, and the socket's session is resolved from the current credentials.
- **Client:** it also reconnects its socket when an answer names other tokens than its stream gave it, at most once every 10 seconds. This covers a socket served by another instance, and it fetches a new sync token first.

There are no new options. The Swift client has the same behavior.
