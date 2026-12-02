#!/usr/bin/env node
// `baredb-prisma` runs the Prisma generator (when Prisma spawns it) or `baredb-prisma models`, which
// prints the engine's tables as Prisma models to paste into schema.prisma, or `baredb-prisma triggers`.
import { register } from "tsx/esm/api";

register();
if (process.argv[2] === "models") {
  const { baredbPrismaModels } = await import("../src/models.ts");
  process.stdout.write(baredbPrismaModels());
} else if (process.argv[2] === "triggers") {
  const { printTriggers } = await import("../src/triggersCli.ts");
  printTriggers(process.argv.slice(3));
} else {
  await import("../src/generator.ts");
}
