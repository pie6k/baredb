import { createEngine, defineMessages } from "@clientdb/server";
import { prismaTransaction } from "@clientdb/prisma";
import { prisma } from "@/lib/prisma";
import { permissions } from "./permissions";
import { schema } from "./schema";

/** Todos ids whose transaction committed, in order (afterCommit). */
export const committedTodos: string[] = [];

/** Clients' changes in Prisma's transaction: a new todo renames its project, in the same commit. */
export const transactionEngine = createEngine({
  permissions,
  transaction: prismaTransaction(prisma, { timeoutMs: 20_000 }),
  messages: defineMessages(schema, { conflict: { todo: { "projectId,title": "This project already has a todo with this title." } } }),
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
