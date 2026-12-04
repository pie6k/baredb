import type { Operation } from "@clientdb/core";
import { createSchema, declareClaim, generateId, model, t } from "@clientdb/schema";
import { defineModelRules, definePermissions, defineRule, type SyncEngine } from "@clientdb/server";

/** The docs' example app (`web/content/docs/public-api-overview.mdx`): accounts, billing and the `$.claim(staffClaim)` claim. */
export const staffClaim = declareClaim("staff");

const user = model({ email: t.string().unique(), name: t.string() }, { load: "eager" });
const team = model({ name: t.string(), slug: t.string().unique() }, { load: "eager" });
const teamMember = model(
  {
    team: t.belongsTo("team", { inverse: "members", onDelete: "cascade" }),
    user: t.belongsTo("user", { inverse: "memberships", eager: true }),
    role: t.enum(["owner", "admin", "member"]).default("member"),
  },
  { load: "eager" },
);
const subscription = model(
  {
    customer: t.belongsTo("user", { inverse: "subscriptions", eager: true }),
    team: t.belongsTo("team", { inverse: "subscriptions" }).nullable(),
    plan: t.enum(["pro", "team"]),
    seats: t.number().default(1),
  },
  { load: "eager" },
);
const license = model(
  {
    subscription: t.belongsTo("subscription", { inverse: "licenses", onDelete: "cascade", eager: true }),
    assignee: t.belongsTo("user", { inverse: "licenses" }).nullable(),
    key: t.string().unique().restricted(),
  },
  { load: "eager" },
);
const device = model(
  {
    license: t.belongsTo("license", { inverse: "devices", onDelete: "cascade", eager: true }),
    user: t.belongsTo("user", { inverse: "devices" }),
    name: t.string(),
  },
  { load: "eager" },
);
const payment = model({
  subscription: t.belongsTo("subscription", { inverse: "payments", eager: true }),
  amount: t.decimal(),
  status: t.enum(["paid", "partiallyRefunded", "refunded"]),
  paidAt: t.timestamp(),
});
const refund = model({
  payment: t.belongsTo("payment", { inverse: "refunds", onDelete: "cascade", eager: true }),
  issuedBy: t.belongsTo("user", { inverse: "issuedRefunds" }),
  amount: t.decimal(),
});

export const framecastSchema = createSchema({ user, team, teamMember, subscription, license, device, payment, refund });

const isTeamMember = defineRule(framecastSchema, "team", (row, $) => {
  return row.members.some((member) => {
    return member.userId.is($.viewer.id);
  });
});

const isTeamAdmin = defineRule(
  framecastSchema,
  "team",
  (row, $) => {
    return row.members.some((member) => {
      return $.and(member.userId.is($.viewer.id), member.role.in(["owner", "admin"]));
    });
  },
  { name: "team.admin" },
);

const canManageBilling = defineRule(framecastSchema, "subscription", (row, $) => {
  return $.anyOf({ customer: row.customerId.is($.viewer.id), teamAdmin: isTeamAdmin(row.team) });
});

export const framecastPermissions = definePermissions(framecastSchema, [
  defineModelRules(framecastSchema, "user", {
    read: (row, $) => {
      return $.anyOf({
        self: row.id.is($.viewer.id),
        teammate: row.memberships.some((membership) => {
          return isTeamMember(membership.team);
        }),
        staff: $.claim(staffClaim),
      });
    },
    query: { fields: { email: ["is", "contains", "endsWith"], name: ["contains"] }, maxLimit: 100 },
  }),
  defineModelRules(framecastSchema, "team", {
    read: (row, $) => {
      return $.or(isTeamMember(row), $.claim(staffClaim));
    },
    update: {
      when: (row) => {
        return isTeamMember(row);
      },
      fields: ["name"],
    },
  }),
  defineModelRules(framecastSchema, "teamMember", {
    read: (row, $) => {
      return $.canRead(row.team);
    },
    update: {
      when: (row) => {
        return isTeamAdmin(row.team);
      },
      fields: ["role"],
    },
  }),
  defineModelRules(framecastSchema, "subscription", {
    read: (row, $) => {
      return $.or(canManageBilling(row), $.claim(staffClaim));
    },
    update: {
      when: (row) => {
        return canManageBilling(row);
      },
      fields: ["seats"],
    },
  }),
  defineModelRules(framecastSchema, "license", {
    read: {
      when: (row, $) => {
        return $.anyOf({ subscription: $.canRead(row.subscription), assignee: row.assigneeId.is($.viewer.id) });
      },
      fields: {
        key: (row, $) => {
          return $.anyOf({ customer: row.subscription.customerId.is($.viewer.id), assignee: row.assigneeId.is($.viewer.id), staff: $.claim(staffClaim) });
        },
      },
    },
  }),
  defineModelRules(framecastSchema, "device", {
    read: (row, $) => {
      return $.canRead(row.license);
    },
    create: {
      when: (row, $) => {
        return row.userId.is($.viewer.id);
      },
    },
    update: {
      when: (row, $) => {
        return row.userId.is($.viewer.id);
      },
      fields: ["name"],
    },
    delete: {
      when: (row, $) => {
        return row.userId.is($.viewer.id);
      },
    },
  }),
  defineModelRules(framecastSchema, "payment", {
    read: (row, $) => {
      return $.canRead(row.subscription);
    },
  }),
  defineModelRules(framecastSchema, "refund", {
    read: (row, $) => {
      return $.canRead(row.payment);
    },
  }),
]);

/**
 * Olga owns the Studio team and pays for its team subscription (two payments); she also has a personal
 * subscription (two payments). Max is a member of Studio. Sam works at Framecast (staff, in no team).
 * Ada is an unrelated customer with one subscription and one payment.
 */
export async function seedFramecast(engine: SyncEngine) {
  const ids = {
    olga: generateId(),
    max: generateId(),
    sam: generateId(),
    ada: generateId(),
    studio: generateId(),
    olgaInStudio: generateId(),
    maxInStudio: generateId(),
    personal: generateId(),
    studioPlan: generateId(),
    adaPlan: generateId(),
    olgaSeat: generateId(),
    olgaLaptop: generateId(),
    personalJanuary: generateId(),
    personalFebruary: generateId(),
    studioJanuary: generateId(),
    studioFebruary: generateId(),
    adaJanuary: generateId(),
  };
  const paid = (id: string, subscriptionId: string, amount: string, paidAt: number): Operation => {
    return { type: "create", model: "payment", id, data: { id, subscriptionId, amount, status: "paid", paidAt } };
  };
  await engine.systemWrite([
    { type: "create", model: "user", id: ids.olga, data: { id: ids.olga, email: "olga@studio.test", name: "Olga" } },
    { type: "create", model: "user", id: ids.max, data: { id: ids.max, email: "max@studio.test", name: "Max" } },
    { type: "create", model: "user", id: ids.sam, data: { id: ids.sam, email: "sam@framecast.test", name: "Sam" } },
    { type: "create", model: "user", id: ids.ada, data: { id: ids.ada, email: "ada@lovelace.test", name: "Ada" } },
    { type: "create", model: "team", id: ids.studio, data: { id: ids.studio, name: "Studio", slug: "studio" } },
    { type: "create", model: "teamMember", id: ids.olgaInStudio, data: { id: ids.olgaInStudio, teamId: ids.studio, userId: ids.olga, role: "owner" } },
    { type: "create", model: "teamMember", id: ids.maxInStudio, data: { id: ids.maxInStudio, teamId: ids.studio, userId: ids.max, role: "member" } },
    { type: "create", model: "subscription", id: ids.personal, data: { id: ids.personal, customerId: ids.olga, teamId: null, plan: "pro" } },
    { type: "create", model: "subscription", id: ids.studioPlan, data: { id: ids.studioPlan, customerId: ids.max, teamId: ids.studio, plan: "team", seats: 2 } },
    { type: "create", model: "subscription", id: ids.adaPlan, data: { id: ids.adaPlan, customerId: ids.ada, teamId: null, plan: "pro" } },
    { type: "create", model: "license", id: ids.olgaSeat, data: { id: ids.olgaSeat, subscriptionId: ids.personal, assigneeId: ids.olga, key: "KEY-OLGA" } },
    { type: "create", model: "device", id: ids.olgaLaptop, data: { id: ids.olgaLaptop, licenseId: ids.olgaSeat, userId: ids.olga, name: "Olga's laptop" } },
    paid(ids.personalJanuary, ids.personal, "12.00", Date.UTC(2026, 0, 1)),
    paid(ids.personalFebruary, ids.personal, "12.00", Date.UTC(2026, 1, 1)),
    paid(ids.studioJanuary, ids.studioPlan, "40.00", Date.UTC(2026, 0, 2)),
    paid(ids.studioFebruary, ids.studioPlan, "40.00", Date.UTC(2026, 1, 2)),
    paid(ids.adaJanuary, ids.adaPlan, "12.00", Date.UTC(2026, 0, 3)),
  ]);
  return ids;
}
