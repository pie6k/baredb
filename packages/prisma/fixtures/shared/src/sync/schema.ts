import { fromPrisma } from "@clientdb/prisma";
import { prismaModels } from "@/generated/clientdb";

export const schema = fromPrisma(prismaModels, {
  models: {
    User: { load: "eager" },
    Project: { load: "eager" },
    Member: { load: "eager", relations: { user: { mayBeUnreadable: true } } },
    Todo: { load: "eager", relations: { author: { mayBeUnreadable: true } } },
  },
});
export type Schema = typeof schema;
