import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { declareClaim } from "@clientdb/schema";
import { createEngine, defineModelRules, definePermissions, type SyncEngine } from "@clientdb/server";
import { fromPrisma } from "@clientdb/prisma";
import { scalar } from "./invoices";

const PG_URL = process.env.CLIENTDB_TEST_PG;
const describePg = PG_URL ? describe : describe.skip;

/** Orders and their lines. The database cascades an order's deletion to its lines, a relation the clientdb schema doesn't declare. */
const datamodel = {
  models: [
    { name: "User", dbName: null, primaryKey: null, fields: [{ ...scalar, name: "id", type: "String", isId: true }] },
    { name: "Order", dbName: null, primaryKey: null, fields: [{ ...scalar, name: "id", type: "String", isId: true }, { ...scalar, name: "code", type: "String" }] },
    {
      name: "Line",
      dbName: null,
      primaryKey: null,
      fields: [{ ...scalar, name: "id", type: "String", isId: true }, { ...scalar, name: "orderId", type: "String" }, { ...scalar, name: "item", type: "String" }],
    },
  ],
  enums: [],
} as const;

const salesClaim = declareClaim("sales");
const schema = fromPrisma(datamodel);
const permissions = definePermissions(schema, [
  defineModelRules(schema, "user", {
    read: (user, $) => {
      return user.id.is($.viewer.id);
    },
  }),
  defineModelRules(schema, "order", {
    read: (_row, $) => {
      return $.claim(salesClaim);
    },
  }),
  defineModelRules(schema, "line", {
    read: (_row, $) => {
      return $.claim(salesClaim);
    },
  }),
]);

describePg("capture triggers", () => {
  const name = `clientdb_ct_${Math.random().toString(36).slice(2, 10)}`;
  let pool: pg.Pool;
  let engine: SyncEngine<typeof schema>;

  beforeAll(async () => {
    const admin = new pg.Client({ connectionString: PG_URL });
    await admin.connect();
    await admin.query(`CREATE DATABASE ${name}`);
    await admin.end();
    const url = new URL(PG_URL!);
    url.pathname = `/${name}`;
    pool = new pg.Pool({ connectionString: url.toString(), max: 4 });
    await pool.query(`
      CREATE TABLE "User" (id text PRIMARY KEY);
      CREATE TABLE "Order" (id text PRIMARY KEY, code text NOT NULL);
      CREATE TABLE "Line" (id text PRIMARY KEY, "orderId" text NOT NULL REFERENCES "Order" (id) ON DELETE CASCADE, item text NOT NULL);
    `);
    engine = createEngine({ permissions, database: pool });
    await engine.setup();
  }, 60_000);

  afterAll(async () => {
    await engine?.stop();
    await pool?.end();
    const admin = new pg.Client({ connectionString: PG_URL });
    await admin.connect();
    await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
    await admin.end();
  });

  let order = "";
  beforeEach(async () => {
    order = `order-${Math.random().toString(36).slice(2, 8)}`;
    await pool.query(`INSERT INTO "Order" (id, code) VALUES ($1, 'A')`, [order]);
    await pool.query(`INSERT INTO "Line" (id, "orderId", item) VALUES ($2 || '-1', $1, 'pen'), ($2 || '-2', $1, 'ink')`, [order, order]);
    await engine.sequenceNow();
  });

  /** The log's latest action per row of `model`, by id: "upsert", "delete", or "invalidate" for a bulk marker. */
  const logged = async (model: string) => {
    const latest = new Map<string, string>();
    for (const { action } of (await pool.query(`SELECT action FROM clientdb.log ORDER BY position`)).rows) {
      const entry = action as { kind: string; model?: string; models?: string[]; id?: string; next?: unknown };
      if (entry.kind === "row" && entry.model === model) latest.set(entry.id!, entry.next ? "upsert" : "delete");
      if (entry.kind === "invalidate" && entry.models?.includes(model)) latest.set("*", "invalidate");
    }
    return latest;
  };
  const queued = async () => Number((await pool.query(`SELECT count(*)::int AS n FROM clientdb.changes`)).rows[0].n);

  it("logs rows the database deletes by cascading an engine write", async () => {
    await engine.systemWrite([{ type: "delete", model: "order", id: order }]);
    await engine.sequenceNow();
    const lines = await logged("line");
    expect([lines.get(`${order}-1`), lines.get(`${order}-2`)]).toEqual(["delete", "delete"]);
  });

  it("logs a changed primary key as the old row's delete and the new row", async () => {
    await pool.query(`UPDATE "Line" SET id = $1 || '-renamed' WHERE id = $1 || '-1'`, [order]);
    await engine.sequenceNow();
    const lines = await logged("line");
    expect([lines.get(`${order}-1`), lines.get(`${order}-renamed`)]).toEqual(["delete", "upsert"]);
  });

  it("logs a truncated table as one model-wide invalidation", async () => {
    await pool.query(`TRUNCATE "Line"`);
    await engine.sequenceNow();
    expect((await logged("line")).get("*")).toBe("invalidate");
  });

  it("setup repairs a dropped capture trigger, and verify reports it", async () => {
    expect(await engine.setup({ printSql: true })).not.toContainEqual(expect.stringMatching(/^CREATE TRIGGER/));
    await pool.query(`DROP TRIGGER clientdb_capture_truncate ON "Order"`);
    const verifying = createEngine({ permissions, database: pool, setup: "verify" });
    expect(await verifying.servingProblem()).toMatch(/capture triggers of "Order"/);
    expect(await engine.setup({ printSql: true })).toContainEqual(expect.stringMatching(/^CREATE TRIGGER clientdb_capture_truncate .*"Order"/));
    await engine.setup();
    expect(await verifying.servingProblem()).toBeNull();
  });

  it("logs a statement over bulkRows as one model-wide invalidation, and so the database cascade deleting those rows", async () => {
    const head = Number((await pool.query(`SELECT head FROM clientdb.head`)).rows[0].head);
    await pool.query(`INSERT INTO "Line" (id, "orderId", item) SELECT $1 || '-bulk-' || n, $1, 'bulk' FROM generate_series(1, 1200) n`, [order]);
    expect(await queued()).toBe(1);
    await engine.sequenceNow();
    const lines = await logged("line");
    expect(lines.get("*")).toBe("invalidate");
    expect([...lines.keys()].some((id) => id.startsWith(`${order}-bulk-`))).toBe(false);

    await pool.query(`DELETE FROM "Order" WHERE id = $1`, [order]);
    await engine.sequenceNow();
    expect(await logged("order")).toContainEqual([order, "delete"]);
    expect((await pool.query(`SELECT count(*)::int AS n FROM clientdb.log WHERE position > $1 AND action->>'kind' = 'invalidate' AND action->'models' ? 'line'`, [head])).rows[0].n).toBe(2);
  });

  it("drains concurrently from several engines without deadlocking", async () => {
    const others = Array.from({ length: 4 }, () => createEngine({ permissions, database: pool }));
    const rounds = 15;
    for (let round = 0; round < rounds; round++) {
      // Changes to the same rows queued in opposite orders, then drained by every engine at once, a few at a time.
      await pool.query(`UPDATE "Order" SET code = code || 'a' WHERE id = $1`, [order]);
      await pool.query(`UPDATE "Line" SET item = item || 'a' WHERE "orderId" = $1`, [order]);
      await pool.query(`UPDATE "Line" SET item = item || 'b' WHERE "orderId" = $1`, [order]);
      await pool.query(`UPDATE "Order" SET code = code || 'b' WHERE id = $1`, [order]);
      await Promise.all([engine, ...others].map((each) => each.sequenceNow()));
    }
    await engine.sequenceNow();
    expect(await queued()).toBe(0);
    const actions = (await pool.query(`SELECT action FROM clientdb.log WHERE action->>'model' = 'order' AND action->>'id' = $1 ORDER BY position`, [order])).rows;
    expect((actions.at(-1)!.action as { content: { code: string } }).content.code).toHaveLength(1 + 2 * rounds);
  });

  it("sequences engine writes and captured writes in the order they committed", async () => {
    const head = Number((await pool.query(`SELECT head FROM clientdb.head`)).rows[0].head);
    await engine.systemWrite([{ type: "create", model: "user", id: `user-step-${order}`, data: { id: `user-step-${order}` } }]);
    await pool.query(`UPDATE "Line" SET item = 'chalk' WHERE id = $1 || '-1'`, [order]);
    await engine.sequenceNow();
    const entries = (await pool.query(`SELECT action FROM clientdb.log WHERE position > $1 ORDER BY position`, [head])).rows
      .map((row) => row.action as { kind: string; model: string; id: string })
      .filter((action) => action.kind === "row")
      .map((action) => `${action.model}:${action.id}`);
    expect(entries).toEqual([`user:user-step-${order}`, `line:${order}-1`]);
  });

  it("wakes the running engine when captured writes and other processes' log entries commit", async () => {
    await engine.start();
    // Only notifications can wake it now.
    clearInterval((engine as unknown as { timer: ReturnType<typeof setInterval> }).timer);
    const until = async (predicate: () => Promise<boolean>) => {
      const deadline = Date.now() + 5000;
      while (!(await predicate())) {
        if (Date.now() > deadline) throw new Error("the engine wasn't woken");
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    };
    await pool.query(`UPDATE "Line" SET item = 'quill' WHERE id = $1 || '-1'`, [order]);
    await until(async () => (await queued()) === 0);
    expect((await logged("line")).get(`${order}-1`)).toBe("upsert");

    const other = createEngine({ permissions, database: pool });
    const head = Number((await pool.query(`SELECT head FROM clientdb.head`)).rows[0].head);
    await other.systemWrite([{ type: "create", model: "user", id: `user-${order}`, data: { id: `user-${order}` } }]);
    await until(async () => Number((await pool.query(`SELECT head FROM clientdb.head`)).rows[0].head) > head);

    await engine.stop();
  });
});
