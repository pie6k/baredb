#!/usr/bin/env node
// `clientdb migrate <module>`: imports the module that creates your engine (e.g. src/sync/engine.ts), runs
// engine.migrate() on a direct connection (DIRECT_URL when set) and engine.prune(), prints the results and closes
// the pool. With --dry-run it prints what they would do instead.
import { findEngine, loadAppModule } from "./appModule";
import type { MigrateResult, MigrationPlan } from "./migrations";
import type { PruneResult } from "./retention";

const usage = "usage: clientdb migrate <module that exports the engine> [--export <name>] [--dry-run]";
const help = `${usage}

  migrate     imports the module, runs engine.migrate() on a direct connection (DIRECT_URL when set),
              then engine.prune() when the engine sets retention, and prints what they did.
              Run it in your deploy step, after your Prisma migrations.
  --dry-run   prints what migrate would do and changes nothing.`;

async function main(argv: readonly string[]) {
  const [command, path] = argv;
  if (command === "--help" || command === "-h" || command === "help") {
    console.log(help);
    return;
  }
  if (command !== "migrate" || !path) throw new Error(usage);
  const flag = argv.indexOf("--export");
  const engine = findEngine(await loadAppModule(path), flag >= 0 ? argv[flag + 1] : undefined, "clientdb migrate");
  try {
    if (argv.includes("--dry-run")) {
      const plan = await engine.migrationPlan();
      console.log(`clientdb: dry run, nothing applied (${describePlan(plan).join(" · ")})`);
      if (plan.refusal) throw new Error(`clientdb migrate would fail: ${plan.refusal}`);
      return;
    }
    console.log(`clientdb: migrated (${describeResult(await engine.migrate()).join(" · ")})`);
    if (engine.retention.log !== null || engine.retention.archived !== null) console.log(`clientdb: pruned (${describePrune(await engine.prune()).join(" · ")})`);
  } finally {
    await engine.close();
  }
}

const list = (items: readonly string[]) => (items.length ? items.join(", ") : "nothing");
const counts = (byModel: Readonly<Record<string, number>>) => list(Object.entries(byModel).map(([model, rows]) => `${rows} ${model}`));

function describeResult(result: MigrateResult): string[] {
  return [
    `applied ${list(result.applied.map(String))}`,
    `rerouted ${list(result.rerouted)}`,
    `reconciled ${counts(result.reconciled)}`,
    ...(result.viewersRecomputed ? ["recomputed viewer groups"] : []),
  ];
}

function describePrune(result: PruneResult): string[] {
  return [
    `${result.logEntries} log entries`,
    `${result.transactions} transaction ids`,
    `archived ${counts(result.archived)}`,
    ...(Object.keys(result.archivedKept).length ? [`kept ${counts(result.archivedKept)} still referenced`] : []),
  ];
}

function describePlan(plan: MigrationPlan): string[] {
  const changes = plan.changes.map((change) => `${change.kind} ${change.model}${"field" in change ? `.${change.field}` : ""}`);
  return [
    ...(plan.firstRun ? ["first run"] : []),
    `would apply ${list(plan.pending.map((migration) => (migration.name ? `${migration.version} (${migration.name})` : String(migration.version))))}`,
    `schema changes ${list(changes)}`,
    `would reroute ${list(plan.rerouted)}`,
    `would adopt ${counts(plan.untracked)}`,
    ...(plan.resync.length ? [`would resync ${list(plan.resync)}`] : []),
    ...(plan.viewersRecomputed ? ["would recompute viewer groups"] : []),
    ...(plan.triggers.missing.length ? [`no capture triggers on ${list(plan.triggers.missing)} (run npx clientdb-prisma triggers)`] : []),
    ...(plan.triggers.unmapped.length ? [`capture triggers on tables no model maps to ${list(plan.triggers.unmapped)}`] : []),
    ...(plan.prune ? [`would prune ${describePrune(plan.prune).join(", ")}`] : []),
  ];
}

main(process.argv.slice(2)).catch((error: Error) => {
  console.error(error.message);
  process.exit(1);
});
