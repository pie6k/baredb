import { defineConfig } from "tsdown";

export default defineConfig({
  entry: ["src/index.ts", "src/cli.ts"],
  format: "esm",
  fixedExtension: false,
  platform: "node",
  tsconfig: "tsconfig.build.json",
  dts: { generator: "tsgo" },
});
