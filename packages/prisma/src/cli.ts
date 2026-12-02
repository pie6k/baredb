#!/usr/bin/env node
// `clientdb-prisma` runs the Prisma generator (when Prisma spawns it), `clientdb-prisma models`, which prints
// the engine's tables as Prisma models to paste into schema.prisma, or `clientdb-prisma triggers`, which prints
// the SQL that captures writes made outside clientdb (save it as a migration).
if (process.argv[2] === "models") {
  const { clientdbPrismaModels } = await import("./models");
  process.stdout.write(clientdbPrismaModels());
} else if (process.argv[2] === "triggers") {
  const { printTriggers } = await import("./triggersCli");
  printTriggers(process.argv.slice(3));
} else {
  await import("./generator");
}

export {};
