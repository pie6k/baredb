import { defineConfig } from "prisma/config";

export default defineConfig({
  schema: "./schema.prisma",
  datasource: { url: process.env.SHAREKIT_DATABASE_URL ?? "postgres://postgres:postgres@localhost:5432/sharekit" },
});
