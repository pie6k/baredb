#!/usr/bin/env node
// `baredb-prisma` runs the Prisma generator (when Prisma spawns it), `baredb-prisma models`, which prints
// the engine's tables as Prisma models to paste into schema.prisma, or `baredb-prisma triggers`, which prints
// the SQL that captures writes made outside baredb (save it as a migration).
if (process.argv[2] === "models") {
  const { baredbPrismaModels } = await import("./models");
  process.stdout.write(baredbPrismaModels());
} else if (process.argv[2] === "triggers") {
  const { printTriggers } = await import("./triggersCli");
  printTriggers(process.argv.slice(3));
} else {
  await import("./generator");
}

export {};
