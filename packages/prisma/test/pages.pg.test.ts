import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ExternalTables, createEngine, defineModelRules, definePermissions, type SyncEngine } from "@clientdb/server";
import { fromPrisma } from "@clientdb/prisma";
import { engineTablesSql } from "./engineTables";
import { invoices } from "./invoices";

const PG_URL = process.env.CLIENTDB_TEST_PG;
const describePg = PG_URL ? describe : describe.skip;

const invoice = invoices.models[0];
const schema = fromPrisma({ ...invoices, models: [{ ...invoice, name: "User", fields: [invoice.fields[0]] }] });
const permissions = definePermissions(schema, [
  defineModelRules(schema, "user", {
    read: (user, $) => {
      return user.id.is($.viewer.id);
    },
  }),
]);

type PlanNode = { "Relation Name"?: string; "Actual Rows": number; "Actual Loops": number; Plans?: PlanNode[] };

function rowsReadFrom(node: PlanNode, relation: string): number {
  const own = node["Relation Name"] === relation ? node["Actual Rows"] * node["Actual Loops"] : 0;
  return own + (node.Plans ?? []).reduce((sum, child) => sum + rowsReadFrom(child, relation), 0);
}

/** Keyset pages of a Prisma table with its side-table rows (adoption, resync, reconcile) on a table the engine already tracks. */
describePg("pages of Prisma-managed rows", () => {
  const name = `clientdb_pages_${Math.random().toString(36).slice(2, 10)}`;
  const count = 20_000;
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
    await pool.query(`CREATE TABLE "User" (id text PRIMARY KEY)`);
    await pool.query(`INSERT INTO "User" (id) SELECT 'user-' || lpad(n::text, 6, '0') FROM generate_series(1, $1::int) n`, [count]);
    engine = createEngine({ permissions, database: pool });
    await engine.migrate();
    await pool.query(`INSERT INTO "User" (id) VALUES ('user-999999')`);
    await pool.query(`ANALYZE`);
  }, 120_000);

  afterAll(async () => {
    await engine?.stop();
    await pool?.end();
    const admin = new pg.Client({ connectionString: PG_URL });
    await admin.connect();
    await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
    await admin.end();
  });

  /** Runs a page through a recorder and returns its rows and how many side-table rows its statement read. */
  async function measuredPage(after: string, untracked: boolean) {
    const statements: { text: string; values: unknown[] }[] = [];
    const recorder = {
      query: async (text: string, values: unknown[] = []) => {
        statements.push({ text, values });
        return pool.query(text, values);
      },
    };
    const tables = engine.tables as ExternalTables;
    const page = await tables.page(recorder as unknown as pg.PoolClient, "user", { tenantId: "default", id: after }, 100, { untracked });
    const statement = statements.find((entry) => entry.text.includes("clientdb_row"))!;
    const explained = await pool.query(`EXPLAIN (ANALYZE, FORMAT JSON) ${statement.text}`, statement.values);
    return { page, sideRowsRead: rowsReadFrom(explained.rows[0]["QUERY PLAN"][0].Plan, "clientdb_row") };
  }

  it("reads only the side-table rows of the page, however far into the table it starts", async () => {
    const { page, sideRowsRead } = await measuredPage("user-010000", false);
    expect(page.map((record) => record.id)).toEqual(Array.from({ length: 100 }, (_, index) => `user-${String(10_001 + index).padStart(6, "0")}`));
    expect(page.every((record) => record.revision > 0)).toBe(true);
    expect(sideRowsRead).toBeLessThanOrEqual(100);
  });

  it("finds untracked rows past tracked ones without reading the side table from its start", async () => {
    const { page, sideRowsRead } = await measuredPage("user-010000", true);
    expect(page.map((record) => record.id)).toEqual(["user-999999"]);
    expect(page[0]!.revision).toBe(0);
    expect(sideRowsRead).toBeLessThanOrEqual(count - 10_000 + 1);
  });
});
