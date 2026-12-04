import pg from "pg";
import type { ForceSyncResult } from "@clientdb/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { declareClaim } from "@clientdb/schema";
import { connectClient, createEngine, createSession, defineModelRules, definePermissions, type ConnectedClient, type SyncEngine } from "@clientdb/server";
import { fromPrisma } from "@clientdb/prisma";
import { scalar } from "./invoices";

const PG_URL = process.env.CLIENTDB_TEST_PG;
const describePg = PG_URL ? describe : describe.skip;

/** Customers, their subscriptions and the subscriptions' payments, on tables a backend also writes with plain SQL. */
const datamodel = {
  models: [
    {
      name: "User",
      dbName: null,
      primaryKey: null,
      fields: [{ ...scalar, name: "id", type: "String", isId: true }, { ...scalar, name: "name", type: "String" }, { ...scalar, kind: "object", name: "subscriptions", type: "Subscription", isList: true, relationName: "SubscriptionToUser", relationFromFields: [], relationToFields: [] }],
    },
    {
      name: "Subscription",
      dbName: null,
      primaryKey: null,
      fields: [
        { ...scalar, name: "id", type: "String", isId: true },
        { ...scalar, name: "customerId", type: "String" },
        { ...scalar, name: "plan", type: "String" },
        { ...scalar, kind: "object", name: "customer", type: "User", relationName: "SubscriptionToUser", relationFromFields: ["customerId"], relationToFields: ["id"] },
        { ...scalar, kind: "object", name: "payments", type: "Payment", isList: true, relationName: "PaymentToSubscription", relationFromFields: [], relationToFields: [] },
      ],
    },
    {
      name: "Payment",
      dbName: null,
      primaryKey: null,
      fields: [
        { ...scalar, name: "id", type: "String", isId: true },
        { ...scalar, name: "subscriptionId", type: "String" },
        { ...scalar, name: "status", type: "String" },
        { ...scalar, kind: "object", name: "subscription", type: "Subscription", relationName: "PaymentToSubscription", relationFromFields: ["subscriptionId"], relationToFields: ["id"] },
      ],
    },
  ],
  enums: [],
} as const;

const staffClaim = declareClaim("staff");
const schema = fromPrisma(datamodel, {
  models: { User: { load: "eager" }, Subscription: { load: "eager" }, Payment: { relations: { subscription: { eager: true } } } },
});
const permissions = definePermissions(schema, [
  defineModelRules(schema, "user", {
    read: (user, $) => {
      return $.anyOf({ self: user.id.is($.viewer.id), staff: $.claim(staffClaim) });
    },
  }),
  defineModelRules(schema, "subscription", {
    read: (subscription, $) => {
      return $.anyOf({ customer: subscription.customerId.is($.viewer.id), staff: $.claim(staffClaim) });
    },
  }),
  defineModelRules(schema, "payment", {
    read: (payment, $) => {
      return $.canRead(payment.subscription);
    },
  }),
]);

describePg("forceSync and revalidation on Prisma-managed tables written without capture", () => {
  const name = `clientdb_fs_${Math.random().toString(36).slice(2, 10)}`;
  let pool: pg.Pool;
  let engine: SyncEngine<typeof schema>;
  let olga: ConnectedClient<typeof schema>;
  let ada: ConnectedClient<typeof schema>;
  const staff = createSession("sam", { claims: [staffClaim(true)], forceSync: true, load: "lazy" });

  beforeAll(async () => {
    const admin = new pg.Client({ connectionString: PG_URL });
    await admin.connect();
    await admin.query(`CREATE DATABASE ${name}`);
    await admin.end();
    const url = new URL(PG_URL!);
    url.pathname = `/${name}`;
    pool = new pg.Pool({ connectionString: url.toString(), max: 6 });
    await pool.query(`
      CREATE TABLE "User" (id text PRIMARY KEY, name text NOT NULL);
      CREATE TABLE "Subscription" (id text PRIMARY KEY, "customerId" text NOT NULL REFERENCES "User" (id), plan text NOT NULL);
      CREATE TABLE "Payment" (id text PRIMARY KEY, "subscriptionId" text NOT NULL REFERENCES "Subscription" (id), status text NOT NULL);
    `);
    engine = createEngine({ permissions, database: pool });
    await engine.start();
    await engine.systemWrite([
      { type: "create", model: "user", id: "olga", data: { id: "olga", name: "Olga" } },
      { type: "create", model: "user", id: "ada", data: { id: "ada", name: "Ada" } },
      { type: "create", model: "user", id: "sam", data: { id: "sam", name: "Sam" } },
      { type: "create", model: "subscription", id: "pro", data: { id: "pro", customerId: "olga", plan: "pro" } },
      { type: "create", model: "payment", id: "january", data: { id: "january", subscriptionId: "pro", status: "paid" } },
      { type: "create", model: "payment", id: "february", data: { id: "february", subscriptionId: "pro", status: "paid" } },
    ]);
    olga = await connectClient(engine, { viewer: "olga", load: "all" });
    ada = await connectClient(engine, { viewer: "ada", load: "all" });
    await engine.idle();
  }, 60_000);

  afterAll(async () => {
    olga?.disconnect();
    ada?.disconnect();
    await engine?.stop();
    await pool?.end();
    const admin = new pg.Client({ connectionString: PG_URL });
    await admin.connect();
    await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
    await admin.end();
  });

  const head = async () => Number((await pool.query(`SELECT head FROM clientdb.head`)).rows[0].head);
  /** Writes made behind clientdb's back: the capture triggers don't fire for this statement. */
  const uncaptured = async (sql: string) => {
    const client = await pool.connect();
    try {
      await client.query(`SET session_replication_role = replica`);
      await client.query(sql);
    } finally {
      await client.query(`RESET session_replication_role`);
      client.release();
    }
  };
  const answered = (result: ForceSyncResult, model: string) =>
    result.actions.flatMap((action) => (action.type === "upsert" && action.model === model ? [action.id] : [])).sort();

  it("answers the rows and their eager children as they are, writing nothing", async () => {
    const before = await head();
    const result = await engine.forceSync(staff, { model: "subscription", ids: ["pro"] });
    expect(answered(result, "subscription")).toEqual(["pro"]);
    expect(answered(result, "payment")).toEqual(["february", "january"]);
    expect(result.missing).toEqual([]);
    await engine.idle();
    expect(await head()).toBe(before);
  });

  it("answers writes made without capture, and a revalidating client repairs itself", async () => {
    await uncaptured(`UPDATE "Payment" SET status = 'refunded' WHERE id = 'january'`);
    await uncaptured(`INSERT INTO "Payment" (id, "subscriptionId", status) VALUES ('march', 'pro', 'paid')`);
    await uncaptured(`DELETE FROM "Payment" WHERE id = 'february'`);
    await engine.idle();
    expect(olga.db.payment.get("january")?.status).toBe("paid");
    expect(olga.db.payment.get("march")).toBeUndefined();

    const result = await engine.forceSync(staff, { model: "subscription", ids: ["pro"] });
    expect(answered(result, "payment")).toEqual(["january", "march"]);
    await olga.db.$view.revalidateAll();
    await engine.idle();
    expect(olga.db.payment.where({ subscriptionId: "pro" }).all.map((payment) => `${payment.id} ${payment.status}`).sort()).toEqual(["january refunded", "march paid"]);
  });

  it("revalidation moves access changed without capture: a subscription moved to another customer, with its payments", async () => {
    await uncaptured(`UPDATE "Subscription" SET "customerId" = 'ada' WHERE id = 'pro'`);
    await olga.db.$view.revalidateAll();
    await ada.db.$view.revalidateAll();
    await engine.idle();
    expect(olga.db.subscription.get("pro")).toBeUndefined();
    expect(olga.db.payment.get("january")).toBeUndefined();
    expect(ada.db.subscription.get("pro")?.customerId).toBe("ada");
    expect(ada.db.payment.where({ subscriptionId: "pro" }).count).toBe(2);
  });

  it("answers a customer allowed to force sync with the rows they read, and a hidden row like a missing one", async () => {
    const olgaSession = createSession("olga", { forceSync: true });
    const hidden = await engine.forceSync(olgaSession, { model: "payment", ids: ["march"] });
    expect(hidden.actions).toEqual([]);
    expect(hidden.missing).toEqual(["march"]);
    const own = await engine.forceSync(createSession("ada", { forceSync: true }), { model: "payment", ids: ["march"] });
    expect(own.missing).toEqual([]);
    expect(answered(own, "payment")).toEqual(["march"]);
  });
});
