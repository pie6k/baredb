import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const src = (path: string) => fileURLToPath(new URL(`./packages/${path}`, import.meta.url));
const packages = ["schema", "core", "client", "mobx", "react", "server", "fixtures", "prisma"];

export default defineConfig({
  resolve: {
    alias: [
      { find: /^@clientdb\/client\/testing$/, replacement: src("client/src/testing/index.ts") },
      ...packages.map((name) => ({ find: new RegExp(`^@clientdb/${name}$`), replacement: src(`${name}/src/index.ts`) })),
    ],
  },
  test: {
    testTimeout: 30_000,
    setupFiles: ["vitest.setup.ts"],
    projects: [
      { extends: true, test: { name: "all", include: ["packages/*/test/**/*.test.{ts,tsx}"] } },
      // Reactivity conformance: the whole client suite again on the MobX adapter.
      { extends: true, test: { name: "client-mobx", include: ["packages/client/test/**/*.test.ts"], env: { CLIENTDB_REACTIVITY: "mobx" } } },
    ],
  },
});
