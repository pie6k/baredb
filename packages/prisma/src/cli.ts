#!/usr/bin/env node
// `clientdb-prisma` runs the Prisma generator (Prisma spawns it with no arguments). The engine's own schema and
// capture triggers are installed by `npx clientdb setup <module>` from @clientdb/server.
const help = `usage: clientdb-prisma

Runs as the Prisma generator: add \`generator clientdb { provider = "clientdb-prisma" }\` to schema.prisma and run
\`prisma generate\`. clientdb needs no Prisma models or migrations of its own: \`npx clientdb setup <module>\`
(or the engine on start) installs schema clientdb and the capture triggers.`;

const command = process.argv[2];
if (command === "--help" || command === "-h" || command === "help") {
  console.log(help);
} else if (command === undefined) {
  const { startGenerator } = await import("./generator");
  startGenerator();
} else {
  console.error(`clientdb-prisma: unknown command "${command}"\n\n${help}`);
  process.exit(1);
}

export {};
