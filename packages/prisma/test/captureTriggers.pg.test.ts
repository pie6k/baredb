import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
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
});
