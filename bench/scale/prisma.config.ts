import { defineConfig } from "prisma/config";

export default defineConfig({
  schema: "./schema.prisma",
  datasource: { url: process.env.CLIENTDB_TEST_PG ?? "postgres://postgres:postgres@localhost:5432/postgres" },
});
