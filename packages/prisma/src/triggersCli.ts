import { readdirSync, readFileSync, existsSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { storageOf, type AnySchema } from "@clientdb/schema";
import { isEngine, loadAppModule } from "@clientdb/server/app-module";
import { syncedTriggersSql } from "./mapping";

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

/** The generator's output when its block sets none (`defaultOutput` in `generator.ts`), relative to schema.prisma. */
export const DEFAULT_OUTPUT = "generated/clientdb";

/**
 * Finds `triggers.sql`, written by the clientdb generator next to its `index.ts`: from `--generated <dir>`,
 * or from the `output` of the `generator clientdb` block of schema.prisma (its default output without one).
 */
export function findTriggersSql(argv: readonly string[], cwd = process.cwd()): string {
  const flag = argv.indexOf("--generated");
  if (flag >= 0 && argv[flag + 1]) return join(resolve(cwd, argv[flag + 1]!), "triggers.sql");
  for (const file of schemaFiles(cwd)) {
    const block = /generator\s+\w+\s*\{[^}]*provider\s*=\s*"[^"]*clientdb-prisma[^"]*"[^}]*\}/m.exec(readFileSync(file, "utf8"))?.[0];
    if (!block) continue;
    const output = /output\s*=\s*"([^"]+)"/.exec(block)?.[1] ?? DEFAULT_OUTPUT;
    return join(resolve(dirname(file), output), "triggers.sql");
  }
  throw new Error("clientdb-prisma triggers: no `generator clientdb` block found in schema.prisma; pass --generated <dir>");
}

/** The schema a module exports (built by `fromPrisma`), directly or as its engine's. */
export function findSchema(module: Record<string, unknown>, name: string | undefined): AnySchema {
  const schemaOf = (value: unknown) => (isEngine(value) ? value.schema : value);
  const isPrismaSchema = (value: unknown) => typeof value === "object" && value !== null && storageOf(value) !== undefined;
  if (name) {
    const value = schemaOf(module[name]);
    if (!isPrismaSchema(value)) throw new Error(`clientdb-prisma triggers: export "${name}" is neither a schema built by fromPrisma nor an engine using one`);
    return value as AnySchema;
  }
  const schemas = [...new Set(Object.values(module).map(schemaOf).filter(isPrismaSchema))];
  if (schemas.length !== 1) throw new Error(`clientdb-prisma triggers: found ${schemas.length} schemas built by fromPrisma in the module; pick one with --export <name>`);
  return schemas[0] as AnySchema;
}

export async function printTriggers(argv: readonly string[]): Promise<void> {
  const module = argv.find((argument, index) => !argument.startsWith("--") && !argv[index - 1]?.startsWith("--"));
  if (module) {
    const flag = argv.indexOf("--export");
    // stdout is the SQL: notes the app module logs while loading go to stderr.
    const { log, info } = console;
    console.log = console.info = console.error;
    try {
      process.stdout.write(syncedTriggersSql(findSchema(await loadAppModule(module), flag >= 0 ? argv[flag + 1] : undefined)));
    } finally {
      Object.assign(console, { log, info });
    }
    return;
  }
  const path = findTriggersSql(argv);
  if (!existsSync(path)) throw new Error(`clientdb-prisma triggers: ${path} does not exist yet; run \`prisma generate\` first`);
  process.stdout.write(readFileSync(path, "utf8"));
}
