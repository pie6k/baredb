import { fromPrisma } from "@clientdb/prisma";
import { prismaModels } from "../generated/clientdb";

export const schema = fromPrisma(prismaModels, {
  omit: { User: ["passwordHash"] },
  models: {
    User: { load: "eager" },
    Project: { load: "eager", restricted: ["inviteCode"], archivable: true },
    Member: { load: "eager" },
    Todo: { load: "eager" },
  },
});
export type Schema = typeof schema;
