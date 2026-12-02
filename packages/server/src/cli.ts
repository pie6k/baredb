#!/usr/bin/env node
// `clientdb migrate <module>`: imports the module that creates your engine (e.g. src/sync/engine.ts), runs
// engine.migrate() on a direct connection (DIRECT_URL when set), prints the result and closes the pool.
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import { SyncEngine } from "./engine";

const usage = "usage: clientdb migrate <module that exports the engine> [--export <name>]";
const help = `${usage}

  migrate   imports the module, runs engine.migrate() on a direct connection (DIRECT_URL when set)
            and prints what it did. Run it in your deploy step, after your Prisma migrations.`;

async function load(path: string): Promise<Record<string, unknown>> {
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

function findEngine(module: Record<string, unknown>, name: string | undefined): SyncEngine {
  if (name) {
    const value = module[name];
    if (!(value instanceof SyncEngine) && !isEngineLike(value)) throw new Error(`clientdb migrate: export "${name}" is not a clientdb engine`);
    return value as SyncEngine;
  }
  const engines = Object.values(module).filter((value) => value instanceof SyncEngine || isEngineLike(value));
  if (engines.length !== 1) throw new Error(`clientdb migrate: found ${engines.length} engines in the module; pick one with --export <name>`);
  return engines[0] as SyncEngine;
}

/** An engine created by another copy of the package (e.g. the app's node_modules vs this CLI's). */
function isEngineLike(value: unknown): boolean {
  return typeof value === "object" && value !== null && typeof (value as SyncEngine).migrate === "function" && typeof (value as SyncEngine).close === "function" && "plan" in value;
}

async function main(argv: readonly string[]) {
  const [command, path] = argv;
  if (command === "--help" || command === "-h" || command === "help") {
    console.log(help);
    return;
  }
  if (command !== "migrate" || !path) throw new Error(usage);
  const flag = argv.indexOf("--export");
  const engine = findEngine(await load(path), flag >= 0 ? argv[flag + 1] : undefined);
  try {
    const result = await engine.migrate();
    const parts = [
      `applied ${result.applied.length ? result.applied.join(", ") : "nothing"}`,
      `rerouted ${result.rerouted.length ? result.rerouted.join(", ") : "nothing"}`,
      `reconciled ${Object.keys(result.reconciled).length ? Object.entries(result.reconciled).map(([model, n]) => `${n} ${model}`).join(", ") : "nothing"}`,
      ...(result.viewersRecomputed ? ["recomputed viewer groups"] : []),
    ];
    console.log(`clientdb: migrated (${parts.join(" · ")})`);
  } finally {
    await engine.close();
  }
}

main(process.argv.slice(2)).catch((error: Error) => {
  console.error(error.message);
  process.exit(1);
});
