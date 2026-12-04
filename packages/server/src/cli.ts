#!/usr/bin/env node
// `clientdb migrate <module>`: imports the module that creates your engine (e.g. src/sync/engine.ts), runs
// engine.migrate() on a direct connection (DIRECT_URL when set) and engine.prune(), prints the results and closes
// the pool. With --dry-run it prints what they would do instead. `clientdb setup <module>` installs schema
// `clientdb` and the capture triggers; with --print-sql it prints the SQL instead, for a migration of your own.
import { existsSync } from "node:fs";
import { findEngine, loadAppModule } from "./appModule";
import type { MigrateResult, MigrationPlan } from "./migrations";
import type { PruneResult } from "./retention";

const usage = "usage: clientdb <migrate|setup> <module that exports the engine> [--export <name>] [--dry-run] [--print-sql]";
const help = `${usage}

  migrate      imports the module, runs engine.migrate() on a direct connection (DIRECT_URL when set),
               then engine.prune(), and prints what they did. Run it once the new release serves: from
               then on, processes of older releases refuse sync requests. Not in a build step.
  --dry-run    prints what migrate would do and changes nothing (safe anywhere).
  setup        installs schema clientdb, the capture triggers and the access plan (engine.setup()). The
               engine does this on its first request with the default setup: "auto".
  --print-sql  prints the SQL setup would run and changes nothing: save it as a migration of your own
               and create the engine with setup: "verify".

Reads .env.local and .env from the working directory first (variables already set win).`;

async function main(argv: readonly string[]) {
  const [command, path] = argv;
  if (command === "--help" || command === "-h" || command === "help") {
    console.log(help);
    return;
  }
  if ((command !== "migrate" && command !== "setup") || !path) throw new Error(usage);
  loadEnvFiles();
  const flag = argv.indexOf("--export");
  const engine = findEngine(await loadAppModule(path), flag >= 0 ? argv[flag + 1] : undefined, `clientdb ${command}`);
  try {
    if (command === "setup") {
      const printSql = argv.includes("--print-sql");
      const statements = await engine.setup({ printSql });
      if (printSql) console.log(statements.map((statement) => `${statement.trim()};`).join("\n\n"));
      else console.log(`clientdb: set up (${statements.length} statements)`);
      return;
    }
    if (argv.includes("--dry-run")) {
      const plan = await engine.migrationPlan();
      console.log(`clientdb: dry run, nothing applied (${describePlan(plan).join(" · ")})`);
      if (plan.refusal) throw new Error(`clientdb migrate would fail: ${plan.refusal}`);
      return;
    }
    console.log(`clientdb: migrated (${describeResult(await engine.migrate()).join(" · ")})`);
    console.log(`clientdb: pruned (${describePrune(await engine.prune()).join(" · ")})`);
  } finally {
    await engine.close();
  }
}

/**
 * `.env.local`, then `.env`, from the working directory, as the Prisma CLI and Next.js read them: an app's
 * DATABASE_URL usually lives there. Variables already set win, and so does `.env.local` over `.env`.
 */
function loadEnvFiles() {
  for (const file of [".env.local", ".env"]) {
    if (!existsSync(file)) continue;
    process.loadEnvFile(file);
    console.error(`clientdb: environment variables loaded from ${file}`);
  }
}

const list = (items: readonly string[]) => (items.length ? items.join(", ") : "nothing");
const counts = (byModel: Readonly<Record<string, number>>) => list(Object.entries(byModel).map(([model, rows]) => `${rows} ${model}`));

function describeResult(result: MigrateResult): string[] {
  return [
    `applied ${list(result.applied.map(String))}`,
    ...(result.planChanged ? ["access plan changed (clients revalidate)"] : []),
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
    ...(plan.setup.length ? [`would install capture triggers on ${list(plan.setup)}`] : []),
    ...(plan.planChanged ? ["access plan would change (clients revalidate)"] : []),
    ...(plan.prune ? [`would prune ${describePrune(plan.prune).join(", ")}`] : []),
  ];
}

main(process.argv.slice(2)).catch((error: Error) => {
  console.error(error.message);
  process.exit(1);
});
