import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it } from "vitest";

const appModule = fileURLToPath(new URL("../src/appModule.ts", import.meta.url));
const tsx = fileURLToPath(new URL("../../../node_modules/tsx/dist/esm/index.mjs", import.meta.url));
const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

it("loads an app module with the path aliases of its nearest tsconfig.json and extensionless imports", () => {
  const root = mkdtempSync(join(tmpdir(), "clientdb-app-"));
  directories.push(root);
  mkdirSync(join(root, "web/src/sync"), { recursive: true });
  writeFileSync(join(root, "web/tsconfig.json"), JSON.stringify({ compilerOptions: { baseUrl: ".", paths: { "@/*": ["src/*"] } } }));
  writeFileSync(join(root, "web/src/answer.ts"), "export const answer: number = 40;\n");
  writeFileSync(join(root, "web/src/sync/helper.ts"), "export const helper = 2;\n");
  writeFileSync(join(root, "web/src/sync/engine.ts"), 'import { answer } from "@/answer";\nimport { helper } from "./helper";\nexport const value: number = answer + helper;\n');
  // Run from the repository root of the "app", whose own tsconfig (none here) knows nothing about the alias.
  const script = `const { loadAppModule } = await import(${JSON.stringify(appModule)}); const module = await loadAppModule("web/src/sync/engine.ts"); console.log(module.value);`;
  const output = execFileSync(process.execPath, ["--import", tsx, "--input-type=module", "-e", script], { cwd: root, encoding: "utf8" });
  expect(output.trim()).toBe("42");
});

it("says how to get the clientdb generator's output when the app module imports it before `prisma generate` wrote it", () => {
  const root = mkdtempSync(join(tmpdir(), "clientdb-app-"));
  directories.push(root);
  mkdirSync(join(root, "web/src/sync"), { recursive: true });
  writeFileSync(join(root, "web/src/sync/engine.ts"), 'import { prismaModels } from "../generated/clientdb";\nexport const value = prismaModels;\n');
  const script = `const { loadAppModule } = await import(${JSON.stringify(appModule)}); await loadAppModule("web/src/sync/engine.ts").catch((error) => console.log(error.message));`;
  const output = execFileSync(process.execPath, ["--import", tsx, "--input-type=module", "-e", script], { cwd: root, encoding: "utf8" });
  expect(output).toContain("generated/clientdb");
  expect(output).toContain("In a monorepo, install @clientdb/prisma in the workspace that runs `prisma generate`");
});
