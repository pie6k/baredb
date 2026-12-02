import { defineConfig } from "tsdown";

export default defineConfig({
  entry: ["src/index.ts", "src/testing/index.ts"],
  format: "esm",
  fixedExtension: false,
  platform: "neutral",
  tsconfig: "tsconfig.build.json",
  dts: { generator: "tsgo" },
});
