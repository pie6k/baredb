import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const bin = new URL("../bin/clientdb-prisma.mjs", import.meta.url).pathname;
const prisma5 = JSON.parse(readFileSync(new URL("./fixtures/generator-input-prisma5.json", import.meta.url), "utf8")) as { datamodel: string; dmmf: unknown };

/** Runs the generator as Prisma does: JSON-RPC requests on stdin, answers read from stderr. */
async function generator(requests: readonly object[], cwd: string): Promise<{ id: number; result?: unknown; error?: { message: string } }[]> {
  const child = spawn(process.execPath, [bin], { cwd, stdio: ["pipe", "pipe", "pipe"] });
  let stderr = "";
  child.stderr.on("data", (chunk) => (stderr += chunk));
  const answers = () => stderr.split("\n").filter((line) => line.startsWith("{")).map((line) => JSON.parse(line));
  for (const request of requests) child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...request })}\n`);
  for (let attempt = 0; attempt < 200 && answers().length < requests.length; attempt++) await new Promise((resolve) => setTimeout(resolve, 50));
  child.kill();
  return answers();
}

const generate = (output: string, overrides: object = {}) => ({
  id: 2,
  method: "generate",
  params: { generator: { output: { value: output } }, dmmf: prisma5.dmmf, datamodel: prisma5.datamodel, datasources: [{ provider: "postgresql", activeProvider: "postgresql" }], ...overrides },
});

describe("the clientdb-prisma generator", () => {
  it("speaks Prisma's generator protocol and writes Prisma 5's datamodel with native types", async () => {
    const project = mkdtempSync(join(tmpdir(), "clientdb-generator-"));
    const output = join(project, "generated");
    const [manifest, generated] = await generator([{ id: 1, method: "getManifest", params: {} }, generate(output)], project);
    expect(manifest).toMatchObject({ id: 1, result: { manifest: { prettyName: "clientdb datamodel", defaultOutput: "./generated/clientdb" } } });
    expect(generated).toMatchObject({ id: 2, result: null });
    const source = readFileSync(join(output, "index.ts"), "utf8");
    expect(source).toContain('"nativeType": [\n            "Uuid",');
    expect(source).not.toContain('"uuid(4)"');
  });

  it("refuses a datasource that isn't PostgreSQL, and a Prisma older than 5, with what to do", async () => {
    const project = mkdtempSync(join(tmpdir(), "clientdb-generator-"));
    const [mysql] = await generator([generate(join(project, "out"), { datasources: [{ provider: "mysql", activeProvider: "mysql" }] })], project);
    expect(mysql!.error!.message).toBe("clientdb generator: clientdb syncs PostgreSQL databases, and this schema's datasource is mysql");

    mkdirSync(join(project, "node_modules/prisma"), { recursive: true });
    writeFileSync(join(project, "node_modules/prisma/package.json"), JSON.stringify({ name: "prisma", version: "4.16.2" }));
    mkdirSync(join(project, "prisma"));
    const [old] = await generator([generate(join(project, "out"), { schemaPath: join(project, "prisma/schema.prisma") })], project);
    expect(old!.error!.message).toBe("clientdb generator: clientdb needs Prisma 5 or later, and this project has Prisma 4");
  });
});
