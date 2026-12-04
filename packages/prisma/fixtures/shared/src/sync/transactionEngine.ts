import { createEngine } from "@clientdb/server";
import { prismaTransaction } from "@clientdb/prisma";
import { prisma } from "@/lib/prisma";
import { permissions } from "./permissions";

/** Todos ids whose transaction committed, in order (afterCommit). */
export const committedTodos: string[] = [];

/** Clients' changes in Prisma's transaction: a new todo renames its project, in the same commit. */
export const transactionEngine = createEngine({
  permissions,
  transaction: prismaTransaction(prisma, { timeoutMs: 20_000 }),
  async beforeCommit(writes, $) {
    for (const { operation, after } of writes.of("todo")) {
      if (operation !== "create" || !after) continue;
      if (after.title === "Refused") throw new Error("refused by the app");
      await $.transaction.project.update({ where: { id: after.projectId }, data: { name: `Launch (${after.title})` } });
      $.afterCommit(() => {
        committedTodos.push(after.id);
      });
    }
  },
});
