import { fromPrisma } from "@clientdb/prisma";
import { prismaModels } from "@/generated/clientdb";

export const schema = fromPrisma(prismaModels, {
  serverOnly: ["AuditEntry"],
  omit: { Payment: ["stripePaymentIntentId"] },
  models: {
    User: { load: "eager" },
    Team: { load: "eager", archivable: true },
    TeamMember: { load: "eager", relations: { user: { eager: true } } },
    Subscription: { load: "eager", id: { prefix: "sub" }, relations: { customer: { eager: true } } },
    License: { load: "eager", restricted: ["key"], relations: { subscription: { eager: true } } },
    Device: { load: "eager", relations: { license: { eager: true } } },
    Payment: { id: { prefix: "pay" }, relations: { subscription: { eager: true } } },
    Refund: { id: { prefix: "ref" }, relations: { payment: { eager: true } } },
  },
});
export type Schema = typeof schema;
