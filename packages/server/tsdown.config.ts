import { defineConfig } from "tsdown";

export default defineConfig({
  entry: ["src/index.ts", "src/next.ts", "src/testingEngine.ts", "src/cli.ts"],
  format: "esm",
  fixedExtension: false,
  platform: "node",
  // `clientdb migrate` loads TypeScript modules through the app's own tsx when installed; never bundle it.
  external: ["tsx", /^tsx\//],
  tsconfig: "tsconfig.build.json",
  dts: { generator: "tsgo" },
});
