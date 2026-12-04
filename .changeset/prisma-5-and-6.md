---
"@clientdb/prisma": patch
"@clientdb/server": patch
---

`@clientdb/prisma` supports Prisma 5 and 6 as well as 7, with no workaround.

- **Generator:** it speaks Prisma's generator protocol itself and depends on none of Prisma's packages, so a Prisma 5 or 6 app gets nothing of Prisma 7 installed. `prisma` is an optional peer dependency (5 or later).
- **Prisma 5 input:** Prisma 5's DMMF is converted in its own module.
  - `@db.*` native types are read from the schema source, including every file of a multi-file schema.
  - `uuid(4)`-style default names read as `uuid()`.
- **Without the generator:** `datamodelSubset(dmmf, { schema })` takes the schema source for a Prisma 5 DMMF, and says so when it's missing.
- **Clear errors:** the generator stops with an error for a datasource that isn't PostgreSQL and for Prisma older than 5.
- **Environment:** `npx clientdb setup` and `migrate` read `.env.local` and `.env` from the working directory, as the Prisma CLI does. Variables already set win.
