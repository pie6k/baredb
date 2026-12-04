import { defineConfig } from "prisma/config";

export default defineConfig({
  schema: "./prisma/schema.prisma",
  datasource: { url: "postgres://localhost:5432/todo" },
});
