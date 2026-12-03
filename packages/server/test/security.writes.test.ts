import { afterEach, expect, it } from "vitest";
import type { Operation, WireTransaction } from "@clientdb/core";
import { createSchema, generateId, model, t } from "@clientdb/schema";
import { createSession, defineModelRules, definePermissions, defineRule, type SyncEngine } from "@clientdb/server";
import { describePg, freshEngine } from "./pg";

const user = model({ name: t.string() }, { load: "eager" });
const team = model({ name: t.string() }, { load: "eager" });
const teamMember = model(
  { team: t.belongsTo("team", { inverse: "members" }), user: t.belongsTo("user", { inverse: "memberships" }), role: t.enum(["admin", "member"]) },
  { load: "eager" },
);
const subscription = model(
  {
    customer: t.belongsTo("user", { inverse: "subscriptions" }),
    plan: t.enum(["free", "pro"]),
    seats: t.number(),
    invoiceCode: t.string().unique(),
    note: t.string().nullable(),
  },
  { load: "eager", archivable: true },
);
const framecast = createSchema({ user, team, teamMember, subscription });

const isAdmin = defineRule(framecast, "team", (row, $) => row.members.some((member) => $.and(member.userId.is($.viewer.id), member.role.is("admin"))), { name: "team.admin" });
const isCustomer = defineRule(framecast, "subscription", (row, $) => row.customerId.is($.viewer.id));

const permissions = definePermissions(framecast, [
  defineModelRules(framecast, "user", { read: (_row, $) => $.authenticated }),
  defineModelRules(framecast, "team", { read: (row, $) => row.members.some((member) => member.userId.is($.viewer.id)) }),
  defineModelRules(framecast, "teamMember", { read: (row, $) => $.canRead(row.team), create: { when: (row) => isAdmin(row.team) } }),
  defineModelRules(framecast, "subscription", {
    read: (row) => isCustomer(row),
    create: { when: (row) => isCustomer(row) },
    // Customers change their seats, but cancelling (0 seats) goes through support.
    update: { when: (row, $) => $.and(isCustomer(row), row.seats.isNot(0)), fields: ["seats", "plan", "note", "invoiceCode"] },
    // Locked subscriptions stay active until support unlocks them.
    archive: { when: (row, $) => $.and(isCustomer(row), row.note.isNot("locked")) },
    query: { fields: { seats: ["gte"] }, maxLimit: 10 },
  }),
]);

const tenant = "framecast";
const ids = { cara: generateId(), adam: generateId(), team: generateId(), adamAdmin: generateId(), subscription: generateId(), other: generateId() };

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function framecastEngine(extra: Parameters<typeof freshEngine>[2] = {}) {
  const env = await freshEngine(framecast, permissions, extra);
  cleanups.push(env.close);
  await env.engine.systemWrite(
    [
      { type: "create", model: "user", id: ids.cara, data: { name: "Cara" } },
      { type: "create", model: "user", id: ids.adam, data: { name: "Adam" } },
      { type: "create", model: "team", id: ids.team, data: { name: "Framecast" } },
      { type: "create", model: "teamMember", id: ids.adamAdmin, data: { teamId: ids.team, userId: ids.adam, role: "admin" } },
      { type: "create", model: "subscription", id: ids.subscription, data: { customerId: ids.cara, plan: "pro", seats: 3, invoiceCode: "INV-1", note: null } },
      { type: "create", model: "subscription", id: ids.other, data: { customerId: ids.adam, plan: "free", seats: 1, invoiceCode: "INV-2", note: null } },
    ],
    { tenant },
  );
  return env;
}

async function write(engine: SyncEngine, viewer: string, ...operations: Operation[]) {
  const transaction: WireTransaction = { clientId: "device", clientTransactionId: generateId(), operations };
  const [result] = await engine.push({ session: createSession(viewer, { tenant }), clientId: "device", transactions: [transaction] });
  return result!;
}

describePg("write path security", () => {
  it("refuses values that don't fit the field, so rules check what Postgres stores", async () => {
    const { engine, pool } = await framecastEngine();
    const update = (data: Record<string, unknown>) => write(engine, ids.cara, { type: "update", model: "subscription", id: ids.subscription, data });
    // The rule compares "0" with 0 and lets it through; Postgres then stores 0 seats.
    expect(await update({ seats: "0" })).toMatchObject({ status: "rejected", rejection: { code: "Validation", message: expect.stringMatching(/subscription\.seats/) } });
    expect(await update({ seats: 0 })).toMatchObject({ status: "rejected", rejection: { code: "Forbidden" } });
    expect(await update({ plan: "enterprise" })).toMatchObject({ status: "rejected", rejection: { code: "Validation", message: expect.stringMatching(/subscription\.plan/) } });
    expect(await update({ seats: null })).toMatchObject({ status: "rejected", rejection: { code: "Validation" } });
    expect(await update({ note: { html: "<b>" } })).toMatchObject({ status: "rejected", rejection: { code: "Validation" } });
    expect(await update({ seats: 5, note: "fine" })).toMatchObject({ status: "ok" });
    const roleless = await write(engine, ids.adam, { type: "create", model: "teamMember", id: generateId(), data: { teamId: ids.team, userId: ids.cara, role: "owner" } });
    expect(roleless).toMatchObject({ status: "rejected", rejection: { code: "Validation", message: expect.stringMatching(/teamMember\.role/) } });
    const stored = await pool.query(`SELECT seats, plan FROM m_subscription WHERE id = $1`, [ids.subscription]);
    expect(stored.rows[0]).toEqual({ seats: 5, plan: "pro" });
  });

  it("stamps archives with the server's clock, so archiving can't backdate a row into the retention purge", async () => {
    const { engine, pool } = await framecastEngine({ retention: { archived: "1d" } });
    const before = Date.now();
    expect(await write(engine, ids.cara, { type: "archive", model: "subscription", id: ids.subscription, archivedAt: 0, archivedBy: ids.adam })).toMatchObject({ status: "ok" });
    const created = generateId();
    const createdArchived = await write(engine, ids.cara, {
      type: "create",
      model: "subscription",
      id: created,
      data: { customerId: ids.cara, plan: "free", seats: 1, invoiceCode: "INV-3", note: null, archivedAt: 0, archivedBy: ids.adam },
    });
    expect(createdArchived).toMatchObject({ status: "ok" });
    const stored = await pool.query(`SELECT id, "archivedAt", "archivedBy" FROM m_subscription WHERE id = ANY($1)`, [[ids.subscription, created]]);
    for (const row of stored.rows) {
      expect(row.archivedAt).toBeGreaterThanOrEqual(before);
      expect(row.archivedBy).toBe(ids.cara);
    }
    expect((await engine.prune()).archived).toEqual({});
  });

  it("checks the archive rule when a create (or restore) arrives archived", async () => {
    const { engine } = await framecastEngine();
    const data = { customerId: ids.cara, plan: "free", seats: 1, invoiceCode: "INV-4", note: "locked" };
    const archived = await write(engine, ids.cara, { type: "create", model: "subscription", id: generateId(), data: { ...data, archivedAt: Date.now(), archivedBy: ids.cara } });
    expect(archived).toMatchObject({ status: "rejected", rejection: { code: "Forbidden", message: expect.stringMatching(/archive subscription/) } });
    const restored = await write(engine, ids.cara, { type: "restore", rows: [{ model: "subscription", data: { ...data, id: generateId(), archivedAt: Date.now(), archivedBy: ids.cara } }] });
    expect(restored).toMatchObject({ status: "rejected", rejection: { code: "Forbidden" } });
    expect(await write(engine, ids.cara, { type: "create", model: "subscription", id: generateId(), data })).toMatchObject({ status: "ok" });
  });

  it("answers unknown and prototype model and field names as unknown", async () => {
    const { engine } = await framecastEngine();
    for (const name of ["constructor", "__proto__", "toString"]) {
      expect(await write(engine, ids.cara, { type: "create", model: name, id: generateId(), data: {} })).toMatchObject({ status: "rejected", rejection: { code: "Validation" } });
      expect(await write(engine, ids.cara, { type: "update", model: "subscription", id: ids.subscription, data: { [name]: 1 } })).toMatchObject({
        status: "rejected",
        rejection: { code: "Validation" },
      });
      expect(await write(engine, ids.cara, { type: "create", model: "subscription", id: generateId(), data: { customerId: ids.cara, plan: "free", seats: 1, invoiceCode: generateId(), note: null, [name]: 1 } })).toMatchObject({
        status: "rejected",
        rejection: { code: "Validation" },
      });
      const session = createSession(ids.cara, { tenant });
      expect((await engine.partialMany(session, [{ model: name, field: null, key: null }])).actions).toEqual([]);
      expect((await engine.partialMany(session, [{ model: "subscription", field: name, key: "x" }])).actions).toEqual([]);
      await expect(engine.query(session, { model: name, where: [], orderBy: null, limit: 10, after: null })).rejects.toMatchObject({ code: "Validation" });
      await expect(engine.query(session, { model: "subscription", where: [{ field: name, op: "is", value: "x" }], orderBy: null, limit: 10, after: null })).rejects.toMatchObject({ code: "Validation" });
    }
  });

  it("tells clients what a database constraint refused without naming tables or constraints", async () => {
    const { engine } = await framecastEngine();
    const duplicate = await write(engine, ids.cara, {
      type: "create",
      model: "subscription",
      id: generateId(),
      data: { customerId: ids.cara, plan: "free", seats: 1, invoiceCode: "INV-1", note: null },
    });
    expect(duplicate).toMatchObject({ status: "rejected", rejection: { code: "Conflict" } });
    expect(duplicate.rejection!.message).not.toMatch(/m_subscription|constraint|duplicate key/);
  });
});
