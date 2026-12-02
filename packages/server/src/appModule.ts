// Loads the app module a CLI is pointed at (`clientdb migrate <module>`, `clientdb-prisma triggers <module>`).
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import { SyncEngine } from "./engine";

export async function loadAppModule(path: string): Promise<Record<string, unknown>> {
  if (/\.(c|m)?tsx?$/.test(path)) {
    // TypeScript modules: through tsx when it is installed; otherwise Node's own type stripping (Node 23.6+).
    try {
      const tsx = (await import("tsx/esm/api" as string)) as { register(): void };
      tsx.register();
    } catch {
      // Not installed: Node strips types itself on recent versions.
    }
  }
  return (await import(pathToFileURL(resolve(path)).href)) as Record<string, unknown>;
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
