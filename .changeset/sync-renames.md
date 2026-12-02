---
"@clientdb/client": minor
"@clientdb/prisma": minor
---

`sync` no longer means three things. `fromPrisma`'s `sync` (the secret-looking columns that may go to clients) is now `notSecret`, and `createDatabaseClient({ sync: false })` (no network) is now `network: false`; the model option became `serverOnly` earlier. The old spellings throw with the new name.
