import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { declareClaim } from "@clientdb/schema";
import { createEngine, defineModelRules, definePermissions, type SyncEngine } from "@clientdb/server";
import { fromPrisma, schemaTriggersSql } from "@clientdb/prisma";
import { engineTablesSql } from "./engineTables";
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

const $sales = declareClaim("sales");
const schema = fromPrisma(datamodel);
const permissions = definePermissions(schema, [
  defineModelRules(schema, "user", {
    read: (user, $) => {
      return user.id.is($.viewer.id);
    },
  }),
  defineModelRules(schema, "order", {
    read: () => {
      return $sales;
    },
  }),
  defineModelRules(schema, "line", {
    read: () => {
      return $sales;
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
    await pool.query(await engineTablesSql());
    await pool.query(`
      CREATE TABLE "User" (id text PRIMARY KEY);
      CREATE TABLE "Order" (id text PRIMARY KEY, code text NOT NULL);
      CREATE TABLE "Line" (id text PRIMARY KEY, "orderId" text NOT NULL REFERENCES "Order" (id) ON DELETE CASCADE, item text NOT NULL);
    `);
    engine = createEngine({ permissions, database: pool });
    await engine.migrate();
    await pool.query(schemaTriggersSql(schema));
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

  /** The log's latest action per row of `model`, by id. */
  const logged = async (model: string) => {
    const latest = new Map<string, string>();
    for (const { actions } of (await pool.query(`SELECT actions FROM clientdb_log ORDER BY sync_id`)).rows) {
      for (const action of actions as { kind: string; model: string; id: string; type: string }[]) if (action.kind === "row" && action.model === model) latest.set(action.id, action.type);
    }
    return latest;
  };
  const tracked = async (model: string) => (await pool.query(`SELECT id FROM clientdb_row WHERE model = $1 ORDER BY id`, [model])).rows.map((row) => row.id);

  it("logs rows the database deletes by cascading an engine write", async () => {
    await engine.systemWrite([{ type: "delete", model: "order", id: order }]);
    await engine.sequenceNow();
    const lines = await logged("line");
    expect([lines.get(`${order}-1`), lines.get(`${order}-2`)]).toEqual(["delete", "delete"]);
    expect((await tracked("line")).filter((id) => id.startsWith(order))).toEqual([]);
  });

  it("logs a changed primary key as the old row's delete and the new row", async () => {
    await pool.query(`UPDATE "Line" SET id = $1 || '-renamed' WHERE id = $1 || '-1'`, [order]);
    await engine.sequenceNow();
    const lines = await logged("line");
    expect([lines.get(`${order}-1`), lines.get(`${order}-renamed`)]).toEqual(["delete", "upsert"]);
    expect((await tracked("line")).filter((id) => id.startsWith(order))).toEqual([`${order}-2`, `${order}-renamed`]);
  });

  it("logs every tracked row of a truncated table as deleted", async () => {
    await pool.query(`TRUNCATE "Line"`);
    await engine.sequenceNow();
    const lines = await logged("line");
    expect([lines.get(`${order}-1`), lines.get(`${order}-2`)]).toEqual(["delete", "delete"]);
    expect(await tracked("line")).toEqual([]);
  });

  it("reports tables whose capture triggers predate TRUNCATE capture as uncaptured", async () => {
    expect(await engine.uncaptured()).toEqual([]);
    await pool.query(`DROP TRIGGER clientdb_capture_truncate ON "Order"`);
    expect(await engine.uncaptured()).toEqual(["order"]);
    await pool.query(schemaTriggersSql(schema));
  });

  it("logs more captured writes than one drain takes, and the rows a database cascade deletes", async () => {
    await pool.query(`INSERT INTO "Line" (id, "orderId", item) SELECT $1 || '-bulk-' || n, $1, 'bulk' FROM generate_series(1, 1200) n`, [order]);
    await engine.sequenceNow();
    const lines = await logged("line");
    expect([...lines].filter(([id, type]) => id.startsWith(`${order}-bulk-`) && type === "upsert")).toHaveLength(1200);

    await pool.query(`DELETE FROM "Order" WHERE id = $1`, [order]);
    await engine.sequenceNow();
    const after = await logged("line");
    expect([...after].filter(([id]) => id.startsWith(order)).every(([, type]) => type === "delete")).toBe(true);
    expect(await logged("order")).toContainEqual([order, "delete"]);
    expect((await tracked("line")).filter((id) => id.startsWith(order))).toEqual([]);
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
      await Promise.all([engine, ...others].map((each) => each.drainChanges(2)));
    }
    await engine.sequenceNow();
    expect((await pool.query(`SELECT count(*)::int AS n FROM clientdb_changes`)).rows[0].n).toBe(0);
    const latest = (await pool.query(`SELECT data FROM clientdb_row WHERE model = 'order' AND id = $1`, [order])).rows[0].data as { code: string };
    expect(latest.code).toHaveLength(1 + 2 * rounds);
  });

  it("sequences captured writes in the same step as outbox rows, after those committed before them", async () => {
    const head = Number((await pool.query(`SELECT head FROM clientdb_head`)).rows[0].head);
    await engine.systemWrite([{ type: "create", model: "user", id: `user-step-${order}`, data: { id: `user-step-${order}` } }]);
    await pool.query(`UPDATE "Line" SET item = 'chalk' WHERE id = $1 || '-1'`, [order]);
    await engine.drainChanges();
    const entries = (await pool.query(`SELECT actions FROM clientdb_log WHERE sync_id > $1 ORDER BY sync_id`, [head])).rows.map((row) => {
      return (row.actions as { kind: string; model: string; id: string }[]).filter((action) => action.kind === "row").map((action) => `${action.model}:${action.id}`);
    });
    expect(entries).toEqual([[`user:user-step-${order}`], [`line:${order}-1`]]);
  });

  it("wakes the running engine when captured writes and other processes' outbox rows commit", async () => {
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
    await until(async () => (await pool.query(`SELECT count(*)::int AS n FROM clientdb_outbox`)).rows[0].n === 0 && (await pool.query(`SELECT count(*)::int AS n FROM clientdb_changes`)).rows[0].n === 0);
    expect((await logged("line")).get(`${order}-1`)).toBe("upsert");

    const other = createEngine({ permissions, database: pool });
    const head = Number((await pool.query(`SELECT head FROM clientdb_head`)).rows[0].head);
    await other.systemWrite([{ type: "create", model: "user", id: `user-${order}`, data: { id: `user-${order}` } }]);
    await until(async () => Number((await pool.query(`SELECT head FROM clientdb_head`)).rows[0].head) > head);

    // Its own notifications don't wake it: it sequences what it commits right away.
    const wake = vi.spyOn(engine, "wake");
    const instance = (engine as unknown as { instance: string }).instance;
    await pool.query(`SELECT pg_notify('clientdb_sequence', $1), pg_notify('clientdb_log', $1)`, [instance]);
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(wake).not.toHaveBeenCalled();
    await pool.query(`SELECT pg_notify('clientdb_log', 'another')`);
    await until(async () => wake.mock.calls.length > 0);
    wake.mockRestore();
    await engine.stop();
  });
});
