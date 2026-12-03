import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { clientdbPrismaModels } from "@clientdb/prisma";

const run = promisify(execFile);
const PRISMA_CLI = createRequire(import.meta.url).resolve("prisma/build/index.js");

/** The engine's tables as `prisma migrate` creates them from `npx clientdb-prisma models`. */
export async function engineTablesSql(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "clientdb-engine-tables-"));
  try {
    await writeFile(join(directory, "schema.prisma"), `datasource db {\n  provider = "postgresql"\n}\n\n${clientdbPrismaModels()}`);
    await writeFile(join(directory, "prisma.config.ts"), `export default { schema: "./schema.prisma", datasource: { url: "postgres://localhost/unused" } };\n`);
    const { stdout } = await run(process.execPath, [PRISMA_CLI, "migrate", "diff", "--from-empty", "--to-schema", "schema.prisma", "--script"], {
      cwd: directory,
      env: { ...process.env, PRISMA_HIDE_UPDATE_MESSAGE: "1" },
    });
    return stdout;
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
