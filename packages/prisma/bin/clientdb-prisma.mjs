#!/usr/bin/env node
// `clientdb-prisma` runs the Prisma generator (when Prisma spawns it) or `clientdb-prisma models`, which
// prints the engine's tables as Prisma models to paste into schema.prisma.
import { register } from "tsx/esm/api";

register();
if (process.argv[2] === "models") {
  const { clientdbPrismaModels } = await import("../src/models.ts");
  process.stdout.write(clientdbPrismaModels());
} else {
  await import("../src/generator.ts");
}
