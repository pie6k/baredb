#!/usr/bin/env node
// `clientdb-prisma` runs the Prisma generator (when Prisma spawns it, with no arguments), `clientdb-prisma models`,
// which prints the engine's tables as Prisma models to paste into schema.prisma, or `clientdb-prisma triggers`,
// which prints the SQL that captures writes made outside clientdb (save it as a migration).
const help = `usage: clientdb-prisma <command>

  models                       print clientdb's tables as Prisma models, to add to schema.prisma
  triggers [--generated <dir>] print the SQL triggers that pick up writes made outside clientdb
                               (save it as a Prisma migration)

Without a command it runs as the Prisma generator: add \`generator clientdb { provider = "clientdb-prisma" }\`
to schema.prisma and run \`prisma generate\`.`;

const command = process.argv[2];
if (command === "--help" || command === "-h" || command === "help") {
  console.log(help);
} else if (command === "models") {
  const { clientdbPrismaModels } = await import("./models");
  process.stdout.write(clientdbPrismaModels());
} else if (command === "triggers") {
  const { printTriggers } = await import("./triggersCli");
  printTriggers(process.argv.slice(3));
} else if (command === undefined) {
  const { startGenerator } = await import("./generator");
  startGenerator();
} else {
  console.error(`clientdb-prisma: unknown command "${command}"\n\n${help}`);
  process.exit(1);
}

export {};
