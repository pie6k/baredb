#!/usr/bin/env node
// `baredb-prisma` runs the Prisma generator (when Prisma spawns it) or `baredb-prisma models`, which
// prints the engine's tables as Prisma models to paste into schema.prisma.
if (process.argv[2] === "models") {
  const { baredbPrismaModels } = await import("./models");
  process.stdout.write(baredbPrismaModels());
} else {
  await import("./generator");
}

export {};
