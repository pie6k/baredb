// Loads the app module a CLI is pointed at (`clientdb migrate <module>`, `clientdb setup <module>`).
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { tsImport } from "tsx/esm/api";
import { SyncEngine } from "./engine";

/**
 * Imports the app's module the way its bundler would: TypeScript, extensionless imports, and the path aliases of the
 * nearest `tsconfig.json` above the module (`@/sync/schema`), through tsx in its own namespace.
 */
export async function loadAppModule(path: string): Promise<Record<string, unknown>> {
  const file = resolve(path);
  const tsconfig = nearestTsconfig(dirname(file));
  try {
    return (await tsImport(pathToFileURL(file).href, { parentURL: import.meta.url, ...(tsconfig ? { tsconfig } : {}) })) as Record<string, unknown>;
  } catch (error) {
    throw missingGeneratedModule(error) ?? error;
  }
}

/**
 * The module imports the clientdb generator's output, which `prisma generate` never wrote: usually the generator
 * didn't run, or (in a monorepo) `@clientdb/prisma` is installed in another workspace than the one that runs
 * `prisma generate`, whose bins Yarn and pnpm don't expose there.
 */
function missingGeneratedModule(error: unknown): Error | null {
  const { code, message } = error as { code?: string; message?: string };
  if ((code !== "ERR_MODULE_NOT_FOUND" && code !== "MODULE_NOT_FOUND") || !/generated[\\/]clientdb/.test(message ?? "")) return null;
  return new Error(
    `${message}\n\nThat is the clientdb generator's output. Run \`prisma generate\` with \`generator clientdb { provider = "clientdb-prisma" }\` in schema.prisma. ` +
      "In a monorepo, install @clientdb/prisma in the workspace that runs `prisma generate` (its `clientdb-prisma` command is only on that workspace's path).",
    { cause: error },
  );
}

function nearestTsconfig(directory: string): string | null {
  for (let current = directory; ; current = dirname(current)) {
    const candidate = join(current, "tsconfig.json");
    if (existsSync(candidate)) return candidate;
    if (dirname(current) === current) return null;
  }
}

/** Also true for an engine created by another copy of the package (e.g. the app's node_modules vs the CLI's). */
export function isEngine(value: unknown): value is SyncEngine {
  if (value instanceof SyncEngine) return true;
  return typeof value === "object" && value !== null && typeof (value as SyncEngine).migrate === "function" && typeof (value as SyncEngine).close === "function" && "plan" in value;
}

/** The module's engine: its `name` export, or its only engine. */
export function findEngine(module: Record<string, unknown>, name: string | undefined, command: string): SyncEngine {
  if (name) {
    const value = module[name];
    if (!isEngine(value)) throw new Error(`${command}: export "${name}" is not a clientdb engine`);
    return value;
  }
  const engines = Object.values(module).filter(isEngine);
  if (engines.length !== 1) throw new Error(`${command}: found ${engines.length} engines in the module; pick one with --export <name>`);
  return engines[0]!;
}
