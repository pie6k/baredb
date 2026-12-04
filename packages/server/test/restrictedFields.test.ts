import { readFileSync } from "node:fs";
import Ajv2020 from "ajv/dist/2020.js";
import { afterEach, describe, expect, expectTypeOf, it } from "vitest";
import type { SyncAction, SyncPacket } from "@clientdb/core";
import { createSchema, declareClaim, exportSchema, generateId, model, t } from "@clientdb/schema";
import {
  connectClient,
  createSession,
  defineModelRules,
  definePermissions,
  defineRule,
  MemorySnapshotStore,
  type BootstrapMessage,
  type SyncEngine,
} from "@clientdb/server";
import { compilePlan } from "../src/permissions/plan";
import { describePg, freshEngine } from "./pg";

const staffClaim = declareClaim("staff");
const ajv = new Ajv2020({ strict: false, allErrors: true });
ajv.addSchema(JSON.parse(readFileSync(new URL("../../../spec/protocol.schema.json", import.meta.url), "utf8")), "protocol");

const user = model({ name: t.string() }, { load: "eager" });
const team = model({ name: t.string() }, { load: "eager" });
const teamMember = model(
  {
    team: t.belongsTo("team", { inverse: "members", onDelete: "cascade" }),
    user: t.belongsTo("user", { inverse: "memberships" }),
    role: t.enum(["admin", "billing", "member"]),
  },
  { load: "eager" },
);
const subscription = model(
  { customer: t.belongsTo("user", { inverse: "subscriptions" }), team: t.belongsTo("team", { inverse: "subscriptions" }).nullable(), plan: t.string() },
  { load: "eager" },
);
const license = model(
  {
    subscription: t.belongsTo("subscription", { inverse: "licenses", onDelete: "cascade", eager: true }),
    assignee: t.belongsTo("user", { inverse: "licenses" }).nullable(),
    // The team billing the seat: billing members of a team read its keys (one relation away, as memberships must be).
    team: t.belongsTo("team", { inverse: "licenses" }).nullable(),
    key: t.string().unique().restricted(),
    maxDevices: t.number().default(2),
  },
  { load: "eager" },
);
const device = model({ license: t.belongsTo("license", { inverse: "devices", onDelete: "cascade" }), name: t.string() }, { load: "eager" });
const receipt = model({
  subscription: t.belongsTo("subscription", { inverse: "receipts", eager: true }),
  total: t.number(),
  cardLast4: t.string().restricted(),
});
const billingSchema = createSchema({ user, team, teamMember, subscription, license, device, receipt });

const isTeamAdmin = defineRule(billingSchema, "team", (row, $) => row.members.some((member) => $.and(member.userId.is($.viewer.id), member.role.in(["admin", "billing"]))), { name: "team.admin" });
const isBilling = defineRule(billingSchema, "team", (row, $) => row.members.some((member) => $.and(member.userId.is($.viewer.id), member.role.is("billing"))), { name: "team.billing" });
const canManageBilling = defineRule(billingSchema, "subscription", (row, $) => $.anyOf({ customer: row.customerId.is($.viewer.id), teamAdmin: isTeamAdmin(row.team) }));

const billingPermissions = definePermissions(billingSchema, [
  defineModelRules(billingSchema, "user", { read: (_row, $) => $.authenticated }),
  defineModelRules(billingSchema, "team", { read: (row, $) => $.or(isTeamAdmin(row), row.members.some((member) => member.userId.is($.viewer.id))) }),
  defineModelRules(billingSchema, "teamMember", { read: (row, $) => $.canRead(row.team) }),
  defineModelRules(billingSchema, "subscription", { read: (row, $) => $.or(canManageBilling(row), $.claim(staffClaim)) }),
  defineModelRules(billingSchema, "license", {
    read: {
      when: (row, $) => $.anyOf({ subscription: $.canRead(row.subscription), assignee: row.assigneeId.is($.viewer.id) }),
      fields: {
        key: (row, $) => $.anyOf({ customer: row.subscription.customerId.is($.viewer.id), assignee: row.assigneeId.is($.viewer.id), billing: isBilling(row.team), staff: $.claim(staffClaim) }),
      },
    },
    update: { when: (row) => canManageBilling(row.subscription), fields: ["assigneeId", "key"] },
  }),
  defineModelRules(billingSchema, "device", { read: (row, $) => $.canRead(row.license) }),
  defineModelRules(billingSchema, "receipt", {
    read: { when: (row, $) => $.canRead(row.subscription), fields: { cardLast4: (row, $) => row.subscription.customerId.is($.viewer.id) } },
    query: { fields: { total: ["gte"] }, maxLimit: 10 },
  }),
]);

const ids = {
  cara: generateId(),
  adam: generateId(),
  mia: generateId(),
  sam: generateId(),
  team: generateId(),
  adamInTeam: generateId(),
  miaInTeam: generateId(),
  subscription: generateId(),
  seat: generateId(),
  miasSeat: generateId(),
  laptop: generateId(),
  receipt: generateId(),
};

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function billing(options: { snapshotStore?: MemorySnapshotStore } = {}) {
  const env = await freshEngine(billingSchema, billingPermissions, options);
  cleanups.push(env.close);
  await env.engine.systemWrite([
    ...(["cara", "adam", "mia", "sam"] as const).map((name) => ({ type: "create" as const, model: "user", id: ids[name], data: { name } })),
    { type: "create", model: "team", id: ids.team, data: { name: "Framecast" } },
    { type: "create", model: "teamMember", id: ids.adamInTeam, data: { teamId: ids.team, userId: ids.adam, role: "admin" } },
    { type: "create", model: "teamMember", id: ids.miaInTeam, data: { teamId: ids.team, userId: ids.mia, role: "member" } },
    { type: "create", model: "subscription", id: ids.subscription, data: { customerId: ids.cara, teamId: ids.team, plan: "pro" } },
    { type: "create", model: "license", id: ids.seat, data: { subscriptionId: ids.subscription, assigneeId: null, teamId: ids.team, key: "KEY-SEAT" } },
    { type: "create", model: "license", id: ids.miasSeat, data: { subscriptionId: ids.subscription, assigneeId: ids.mia, teamId: ids.team, key: "KEY-MIA" } },
    { type: "create", model: "device", id: ids.laptop, data: { licenseId: ids.seat, name: "Laptop" } },
    { type: "create", model: "receipt", id: ids.receipt, data: { subscriptionId: ids.subscription, total: 120, cardLast4: "4242" } },
  ]);
  return env.engine;
}

const keyIndex = billingSchema.meta.license.fieldIndex.key!;
const cardIndex = billingSchema.meta.receipt.fieldIndex.cardLast4!;

async function bootstrapOf(engine: SyncEngine, viewer: string, claims: readonly ReturnType<typeof staffClaim>[] = []) {
  const messages: BootstrapMessage[] = [];
  for await (const message of engine.bootstrap(createSession(viewer, { claims }))) messages.push(message);
  return (model: string) => new Map(messages.flatMap((message) => (message.type === "rows" && message.model === model ? message.rows.map((row) => [row[0] as string, row] as const) : [])));
}

const upserts = (actions: readonly SyncAction[], model: string) =>
  new Map(actions.flatMap((action) => (action.type === "upsert" && action.model === model ? [[action.id, action] as const] : [])));

describePg("restricted fields", () => {
  it("bootstraps the row to every reader and the field only to those its rule allows", async () => {
    const engine = await billing();
    const width = billingSchema.meta.license.fieldNames.length;
    const cara = (await bootstrapOf(engine, ids.cara))("license");
    expect(cara.get(ids.seat)![keyIndex]).toBe("KEY-SEAT");
    expect(cara.get(ids.seat)).toHaveLength(width + 1);
    const adam = (await bootstrapOf(engine, ids.adam))("license");
    expect([...adam.keys()].sort()).toEqual([ids.seat, ids.miasSeat].sort());
    expect(adam.get(ids.seat)![keyIndex]).toBeNull();
    expect(adam.get(ids.seat)![width + 1]).toEqual(["key"]);
    const mia = (await bootstrapOf(engine, ids.mia))("license");
    expect([...mia.keys()]).toEqual([ids.miasSeat]);
    expect(mia.get(ids.miasSeat)![keyIndex]).toBe("KEY-MIA");
    const sam = (await bootstrapOf(engine, ids.sam, [staffClaim(true)]))("license");
    expect(sam.get(ids.seat)![keyIndex]).toBe("KEY-SEAT");
    // Rows whose fields the viewer all reads end with their stamp.
    expect((await bootstrapOf(engine, ids.adam))("subscription").get(ids.subscription)).toHaveLength(billingSchema.meta.subscription.fieldNames.length + 1);
  });

  it("shares snapshot chunks of models without restricted fields, and masks the others per viewer", async () => {
    const store = new MemorySnapshotStore();
    const engine = await billing({ snapshotStore: store });
    await engine.systemWrite([{ type: "create", model: "teamMember", id: generateId(), data: { teamId: ids.team, userId: ids.cara, role: "admin" } }]);
    expect((await bootstrapOf(engine, ids.adam))("license").get(ids.seat)![keyIndex]).toBeNull();
    const hits = engine.stats.snapshotHits;
    const cara = await bootstrapOf(engine, ids.cara);
    expect(cara("license").get(ids.seat)![keyIndex]).toBe("KEY-SEAT");
    // Users (read by every authenticated viewer) come from Adam's chunk.
    expect(engine.stats.snapshotHits).toBeGreaterThan(hits);
    expect(cara("user").size).toBe(4);
    expect((await bootstrapOf(engine, ids.adam))("license").get(ids.seat)![keyIndex]).toBeNull();
  });

  it("masks lazy rows in cascades, lazy loads and server queries", async () => {
    const engine = await billing();
    const cascaded = (await bootstrapOf(engine, ids.adam))("receipt");
    expect(cascaded.get(ids.receipt)![cardIndex]).toBeNull();
    expect((await bootstrapOf(engine, ids.cara))("receipt").get(ids.receipt)![cardIndex]).toBe("4242");

    const adamLoad = upserts((await engine.partial(createSession(ids.adam), "receipt", "subscriptionId", ids.subscription)).actions, "receipt").get(ids.receipt)!;
    expect(adamLoad.row[cardIndex]).toBeNull();
    expect(adamLoad.hidden).toEqual(["cardLast4"]);
    const caraLoad = upserts((await engine.partial(createSession(ids.cara), "receipt", "id", ids.receipt)).actions, "receipt").get(ids.receipt)!;
    expect(caraLoad.row[cardIndex]).toBe("4242");
    expect(caraLoad.hidden).toBeUndefined();

    const request = { model: "receipt", where: [{ field: "total", op: "gte" as const, value: 100 }], orderBy: null, limit: 10, after: null };
    expect(upserts((await engine.query(createSession(ids.adam), request)).actions, "receipt").get(ids.receipt)!.row[cardIndex]).toBeNull();
    expect(upserts((await engine.query(createSession(ids.cara), request)).actions, "receipt").get(ids.receipt)!.row[cardIndex]).toBe("4242");
    await expect(engine.query(createSession(ids.cara), { ...request, orderBy: ["cardLast4", "asc"] })).rejects.toThrow("receipt.cardLast4 is restricted, so queries can't order by it");
  });

  it("masks live updates and pulls; rows whose read rule is $.canRead(license) name no tokens of their own", async () => {
    const engine = await billing();
    const packets = { adam: [] as SyncPacket[], cara: [] as SyncPacket[] };
    await engine.connect({ session: createSession(ids.adam), clientId: "adam", send: (packet) => packets.adam.push(packet) });
    await engine.connect({ session: createSession(ids.cara), clientId: "cara", send: (packet) => packets.cara.push(packet) });
    const head = packets.adam.at(-1)!.syncId!;
    await engine.systemWrite([{ type: "update", model: "license", id: ids.seat, data: { key: "KEY-ROTATED", maxDevices: 3 } }]);
    await engine.idle();
    const live = (viewer: keyof typeof packets) => upserts(packets[viewer].flatMap((packet) => packet.actions), "license").get(ids.seat)!;
    expect(live("adam").row[keyIndex]).toBeNull();
    expect(live("adam").row[billingSchema.meta.license.fieldIndex.maxDevices!]).toBe(3);
    expect(live("cara").row[keyIndex]).toBe("KEY-ROTATED");

    const pulled: SyncAction[] = [];
    for await (const message of engine.pull({ session: createSession(ids.adam), clientId: "adam-pull", since: head, knownTokens: await engine.sessionTokens(createSession(ids.adam), engine.pool), planHash: engine.plan.hash })) if (message.type === "actions") pulled.push(...message.actions);
    expect(upserts(pulled, "license").get(ids.seat)!.row[keyIndex]).toBeNull();
    expect(upserts(pulled, "license").get(ids.seat)!.hidden).toEqual(["key"]);
    expect(live("cara").hidden).toBeUndefined();
    for (const action of [...pulled, live("cara")]) expect(ajv.validate("protocol#/$defs/SyncAction", action), ajv.errorsText()).toBe(true);

    const laptop = (await engine.pool.query(`SELECT action FROM clientdb.log WHERE action->>'kind' = 'row' AND action->>'id' = $1`, [ids.laptop])).rows[0].action;
    expect(laptop.tokens).toEqual([]);
    expect(laptop.edgeKeys.length).toBeGreaterThan(0);
  });

  it("reveals the field when the viewer gains access and hides it again when they lose it", async () => {
    const engine = await billing();
    const adam = await connectClient(engine, { schema: billingSchema, viewer: ids.adam });
    cleanups.push(async () => adam.disconnect());
    const seat = () => adam.db.license.get(ids.seat)!;
    expect(seat().key).toBeUndefined();
    expect(seat().maxDevices).toBe(2);

    await adam.setSession({ claims: [staffClaim(true)] });
    await engine.idle();
    expect(seat().key).toBe("KEY-SEAT");
    await adam.setSession({ claims: [] });
    await engine.idle();
    expect(seat().key).toBeUndefined();

    await engine.systemWrite([{ type: "update", model: "teamMember", id: ids.adamInTeam, data: { role: "billing" } }]);
    await engine.idle();
    expect(seat().key).toBe("KEY-SEAT");
    expect(adam.db.license.get(ids.miasSeat)!.key).toBe("KEY-MIA");
    await engine.systemWrite([{ type: "update", model: "teamMember", id: ids.adamInTeam, data: { role: "admin" } }]);
    await engine.idle();
    expect(seat().key).toBeUndefined();
    expect(seat().toJSON().key).toBeUndefined();

    await engine.systemWrite([{ type: "update", model: "license", id: ids.seat, data: { assigneeId: ids.adam } }]);
    await engine.idle();
    expect(seat().key).toBe("KEY-SEAT");
    await engine.systemWrite([{ type: "update", model: "license", id: ids.seat, data: { assigneeId: null } }]);
    await engine.idle();
    expect(seat().key).toBeUndefined();
  });

  it("lets only viewers who read a restricted field change it", async () => {
    const engine = await billing();
    const write = (viewer: string, data: Record<string, unknown>) =>
      engine.mutate({ session: createSession(viewer), clientId: viewer }, { clientId: viewer, clientTransactionId: generateId(), operations: [{ type: "update", model: "license", id: ids.seat, data }] });
    expect(await write(ids.adam, { key: "KEY-ADAM" })).toMatchObject({ ok: false, rejection: { code: "Forbidden", message: "license.update key (the viewer can't read it)" } });
    expect(await write(ids.adam, { assigneeId: ids.mia })).toEqual({ ok: true });
    expect(await write(ids.cara, { key: "KEY-CARA" })).toEqual({ ok: true });
  });

  it("refuses naming a restricted field the viewer can't read even when the value is unchanged, so updates can't test guesses", async () => {
    const engine = await billing();
    const guess = async (key: string) => {
      const transaction = { clientId: "adam", clientTransactionId: generateId(), operations: [{ type: "update" as const, model: "license", id: ids.seat, data: { key } }] };
      const [result] = await engine.push({ session: createSession(ids.adam), clientId: "adam", transactions: [transaction] });
      return result!;
    };
    const right = await guess("KEY-SEAT");
    const wrong = await guess("KEY-WRONG");
    expect(right).toMatchObject({ status: "rejected", rejection: { code: "Forbidden" } });
    expect(right.rejection!.message).toBe(wrong.rejection!.message);
  });

  it("types restricted fields as possibly undefined on clients", async () => {
    const engine = await billing();
    const cara = await connectClient(engine, { schema: billingSchema, viewer: ids.cara });
    cleanups.push(async () => cara.disconnect());
    const seat = cara.db.license.get(ids.seat)!;
    expect(seat.key).toBe("KEY-SEAT");
    expectTypeOf(seat.key).toEqualTypeOf<string | undefined>();
    expectTypeOf(seat.maxDevices).toEqualTypeOf<number>();
    expectTypeOf(seat.toJSON().key).toEqualTypeOf<string | undefined>();
  });
});

describe("restricted field rules", () => {
  const restrictedOnly = createSchema({ user, team, teamMember, subscription, license, device, receipt });
  const base = [
    defineModelRules(restrictedOnly, "user", { read: (_row, $) => $.authenticated }),
    defineModelRules(restrictedOnly, "team", { read: (_row, $) => $.authenticated }),
    defineModelRules(restrictedOnly, "subscription", { read: (row, $) => row.customerId.is($.viewer.id) }),
    defineModelRules(restrictedOnly, "teamMember", { read: (row, $) => $.canRead(row.team) }),
    defineModelRules(restrictedOnly, "device", { read: (row, $) => $.canRead(row.license) }),
  ];
  const receiptRules = defineModelRules(restrictedOnly, "receipt", { read: { when: (row, $) => $.canRead(row.subscription), fields: { cardLast4: (row, $) => row.subscription.customerId.is($.viewer.id) } } });

  it("requires a field rule for every restricted field in strict mode", () => {
    const withoutKeyRule = [...base, receiptRules, defineModelRules(restrictedOnly, "license", { read: (row, $) => $.canRead(row.subscription) })];
    expect(() => definePermissions(restrictedOnly, withoutKeyRule)).toThrow(
      'definePermissions: license.key is restricted but no field rule says who reads it: read: { when, fields: { key: (row, $) => … } } in defineModelRules(schema, "license", …)',
    );
    const permissions = definePermissions(restrictedOnly, withoutKeyRule, { strict: false });
    expect(permissions.fieldRead.license).toBeUndefined();
  });

  it("takes field rules only for restricted fields", () => {
    const rules = [
      ...base,
      receiptRules,
      // @ts-expect-error maxDevices isn't restricted
      defineModelRules(restrictedOnly, "license", { read: { when: (row, $) => $.canRead(row.subscription), fields: { key: (row, $) => $.canRead(row.subscription), maxDevices: (row, $) => $.canRead(row.subscription) } } }),
    ];
    expect(() => definePermissions(restrictedOnly, rules)).toThrow(`defineModelRules(schema, "license", { read }): "maxDevices" isn't restricted; only fields declared with .restricted() take a field rule`);
  });

  it("takes no field rules on a model without restricted fields", () => {
    // @ts-expect-error subscription has no restricted fields
    const rules = [defineModelRules(restrictedOnly, "subscription", { read: { when: (row, $) => row.customerId.is($.viewer.id), fields: { plan: (row, $) => row.customerId.is($.viewer.id) } } })];
    expect(() => definePermissions(restrictedOnly, rules, { strict: false })).toThrow(`defineModelRules(schema, "subscription", { read }): "plan" isn't restricted; only fields declared with .restricted() take a field rule`);
  });

  it("keeps restricted fields out of query rules", () => {
    const rules = [
      ...base,
      defineModelRules(restrictedOnly, "license", { read: { when: (row, $) => $.canRead(row.subscription), fields: { key: (row, $) => $.canRead(row.subscription) } } }),
      defineModelRules(restrictedOnly, "receipt", {
        read: { when: (row, $) => $.canRead(row.subscription), fields: { cardLast4: (row, $) => row.subscription.customerId.is($.viewer.id) } },
        // @ts-expect-error cardLast4 is restricted
        query: { fields: { cardLast4: ["is"] }, maxLimit: 10 },
      }),
    ];
    expect(() => definePermissions(restrictedOnly, rules)).toThrow(`defineModelRules(schema, "receipt", { query }): "cardLast4" is restricted, so queries can't filter by it`);
  });

  it("compiles field rules into terms of their own", () => {
    const { plan } = compilePlan(billingSchema, billingPermissions);
    const withFields = Object.entries(plan.models).filter(([, access]) => Object.keys(access.fields).length).map(([model]) => model);
    expect(withFields).toEqual(["license", "receipt"]);
    expect(Object.keys(plan.models.license!.fields)).toEqual(["key"]);
    expect(plan.models.license!.fields.key!.some((term) => term.atoms.some((atom) => atom.type === "claim" && atom.name === "staff"))).toBe(true);
    expect(plan.models.device!.read.every((term) => term.atoms.some((atom) => atom.type === "edge" && atom.model === "license"))).toBe(true);
  });

  it("exports restricted fields in the schema IR and keeps them out of load keys", () => {
    const ir = exportSchema(billingSchema);
    const licenseIR = ir.models.find((entry) => entry.name === "license")!;
    expect(licenseIR.fields.find((field) => field.name === "key")).toMatchObject({ restricted: true, unique: true });
    expect(licenseIR.fields.find((field) => field.name === "maxDevices")).not.toHaveProperty("restricted");
    expect(licenseIR.loadKeys).not.toContain("key");
    const open = createSchema({ user, team, teamMember, subscription, license: model({ subscription: t.belongsTo("subscription", { inverse: "licenses", onDelete: "cascade" }), key: t.string() }), device, receipt });
    expect(open.meta.license.hash).not.toBe(createSchema({ user, team, teamMember, subscription, license: model({ subscription: t.belongsTo("subscription", { inverse: "licenses", onDelete: "cascade" }), key: t.string().restricted() }), device, receipt }).meta.license.hash);
  });
});
