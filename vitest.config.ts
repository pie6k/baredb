import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const pkg = (name: string) => fileURLToPath(new URL(`./packages/${name}/src/index.ts`, import.meta.url));

export default defineConfig({
  resolve: {
    alias: {
      "@clientdb/schema": pkg("schema"),
      "@clientdb/client": pkg("client"),
      "@clientdb/mobx": pkg("mobx"),
      "@clientdb/react": pkg("react"),
      "@clientdb/server": pkg("server"),
      "@clientdb/fixtures": pkg("fixtures"),
    },
  },
  test: {
    include: ["packages/*/test/**/*.test.{ts,tsx}"],
    typecheck: { enabled: false },
    testTimeout: 30_000,
  },
});
