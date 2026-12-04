---
"@clientdb/server": patch
---

`npx clientdb setup` and `migrate` explain a missing `generated/clientdb` module. It means `prisma generate` hasn't written it, usually because, in a monorepo, `@clientdb/prisma` isn't installed in the workspace that runs `prisma generate`. The docs now say to install it there.
