import { readdirSync, readFileSync, existsSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

/** schema.prisma files in the usual places (single file, or a multi-file `prisma/schema` folder). */
function schemaFiles(cwd: string): string[] {
  const out: string[] = [];
  for (const candidate of ["prisma/schema.prisma", "schema.prisma", "prisma/schema"]) {
    const path = join(cwd, candidate);
    if (!existsSync(path)) continue;
    if (statSync(path).isDirectory()) for (const file of readdirSync(path)) file.endsWith(".prisma") && out.push(join(path, file));
    else out.push(path);
  }
  return out;
}

/**
 * Finds `triggers.sql`, written by the clientdb generator next to its `index.ts`: from `--generated <dir>`,
 * or from the `output` of the `generator clientdb` block of schema.prisma.
 */
export function findTriggersSql(argv: readonly string[], cwd = process.cwd()): string {
  const flag = argv.indexOf("--generated");
  if (flag >= 0 && argv[flag + 1]) return join(resolve(cwd, argv[flag + 1]!), "triggers.sql");
  for (const file of schemaFiles(cwd)) {
    const block = /generator\s+\w+\s*\{[^}]*provider\s*=\s*"[^"]*clientdb-prisma[^"]*"[^}]*\}/m.exec(readFileSync(file, "utf8"))?.[0];
    const output = block && /output\s*=\s*"([^"]+)"/.exec(block)?.[1];
    if (output) return join(resolve(dirname(file), output), "triggers.sql");
  }
  throw new Error("clientdb-prisma triggers: no `generator clientdb` block with an `output` found; pass --generated <dir>");
}

export function printTriggers(argv: readonly string[]): void {
  const path = findTriggersSql(argv);
  if (!existsSync(path)) throw new Error(`clientdb-prisma triggers: ${path} does not exist yet; run \`prisma generate\` first`);
  process.stdout.write(readFileSync(path, "utf8"));
}
