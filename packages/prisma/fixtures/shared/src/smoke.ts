// The fixture app's end-to-end check: writes through Prisma Client reach a client over HTTP, and a client's writes
// land in Prisma's uuid, varchar, decimal and timestamptz columns as Prisma reads them.
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { createDatabaseClient } from "@clientdb/client";
import { createSession, createSyncServer } from "@clientdb/server";
import { generateId } from "@clientdb/schema";
import { prisma } from "@/lib/prisma";
import { currentProjectClaim, supportClaim } from "@/sync/claims";
import { engine } from "@/sync/engine";
import { schema } from "@/sync/schema";
import { committedTodos, transactionEngine } from "@/sync/transactionEngine";

function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`smoke: ${message}`);
}

async function eventually(condition: () => boolean, message: string) {
  for (let attempt = 0; attempt < 100 && !condition(); attempt++) await new Promise((resolve) => setTimeout(resolve, 50));
  check(condition(), message);
}

const alice = await prisma.user.create({ data: { email: "alice@example.com", name: "Alice" } });
const bob = await prisma.user.create({ data: { email: "bob@example.com", name: "Bob" } });
const project = await prisma.project.create({ data: { name: "Launch", budget: "1234.50" } });
await prisma.member.create({ data: { projectId: project.id, userId: alice.id, role: "admin" } });
const fromPrisma = await prisma.todo.create({ data: { projectId: project.id, authorId: alice.id, title: "Written by Prisma" } });

// A token is the viewer's id; `<id>:support:<projectId>` is a support agent looking at that project.
const sync = createSyncServer(engine, {
  session: (request) => {
    const [viewer, support, currentProject] = (request.headers.authorization?.slice("Bearer ".length) ?? "").split(":");
    if (!viewer) return null;
    return { viewer, claims: [supportClaim(support === "support"), currentProjectClaim(currentProject ?? null)] };
  },
});
const server = createServer();
sync.attach(server);
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/sync`;

const db = createDatabaseClient({ schema, url, token: () => alice.id });
try {
  await db.$ready();
  await db.$sync();
  check(db.todo.get(fromPrisma.id)?.title === "Written by Prisma", "a todo Prisma Client created reaches the client");
  check(db.project.get(project.id)?.budget === "1234.50", `the decimal budget arrives exactly (${db.project.get(project.id)?.budget})`);
  check(typeof db.user.get(alice.id)?.createdAt === "number", "timestamptz arrives as a timestamp");
  check(!db.user.get(bob.id), "Bob, in no project of Alice's, stays on the server");

  // The client creates a todo: its id and externalRef are UUIDs it generates, into @db.Uuid columns.
  const created = db.todo.create({ projectId: project.id, authorId: alice.id, title: "Written by the client" });
  await db.$sync();
  const stored = await prisma.todo.findUnique({ where: { id: created.id } });
  check(stored?.title === "Written by the client", "the client's todo is in Prisma's table");
  check(/^[0-9a-f-]{36}$/.test(stored.externalRef) && stored.externalRef === created.externalRef, "its externalRef is the client's UUID");
  check(stored.updatedAt instanceof Date, "@updatedAt is filled in");

  // Prisma Client writes again: an update and a delete reach the client.
  await prisma.todo.update({ where: { id: created.id }, data: { done: true, title: "Done in Prisma" } });
  await prisma.todo.delete({ where: { id: fromPrisma.id } });
  await engine.sequenceNow();
  await db.$sync();
  await eventually(() => db.todo.get(created.id)?.done === true && !db.todo.get(fromPrisma.id), "Prisma's update and delete reach the client");

  // The same change in the app's Prisma transaction: the hook's Prisma write commits with it, then afterCommit runs.
  const transaction = (title: string) => {
    const id = generateId();
    const data = { id, projectId: project.id, authorId: alice.id, title, done: false, externalRef: crypto.randomUUID(), updatedAt: Date.now() };
    return { id, result: transactionEngine.mutate({ session: createSession(alice.id), clientId: "smoke" }, { clientId: "smoke", clientTransactionId: generateId(), operations: [{ type: "create", model: "todo", id, data }] }) };
  };
  const kept = transaction("Planned");
  check((await kept.result).ok, "a change in Prisma's transaction commits");
  check((await prisma.project.findUnique({ where: { id: project.id } }))?.name === "Launch (Planned)", "beforeCommit's Prisma write committed with it");
  check(committedTodos.join() === kept.id, "afterCommit ran once the transaction committed");
  const refused = transaction("Refused");
  check(!(await refused.result).ok && !(await prisma.todo.findUnique({ where: { id: refused.id } })), "a refusal in beforeCommit rolls the change back");
  const tooLong = await transaction("x".repeat(300)).result;
  check(!tooLong.ok && tooLong.rejection.message === "a value doesn't fit its database column (create todo)", `Prisma's database errors are worded as pg's (${JSON.stringify(tooLong)})`);
  const duplicate = await transaction("Planned").result;
  check(!duplicate.ok && duplicate.rejection.message === "This project already has a todo with this title.", `a duplicate is worded by its @@unique key (${JSON.stringify(duplicate)})`);
  check(committedTodos.length === 1, "afterCommit never ran for a rolled-back change");

  // Claims: Bob is in no project, but a support session reads every project, and the todos of the one it looks at.
  const support = createDatabaseClient({ schema, url, token: () => `${bob.id}:support:${project.id}` });
  try {
    await support.$ready();
    await support.$sync();
    check(support.$session.claim(supportClaim) === true && support.$session.claim(currentProjectClaim) === project.id, "the client reads the session's claims");
    check(support.project.get(project.id)?.name === "Launch (Planned)", "the support claim reads a project Bob isn't in");
    check(support.todo.get(created.id)?.title === "Done in Prisma", "the currentProject claim reads that project's todos");
  } finally {
    await support.$close();
  }
  console.log("smoke: ok");
} finally {
  await db.$close();
  await sync.close();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await engine.close();
  await transactionEngine.close();
  await prisma.$disconnect();
}
