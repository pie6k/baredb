import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { generateId, storageOf } from "@clientdb/schema";
import { ExternalTables, type ExternalMapping } from "@clientdb/server";
import { fromPrisma } from "@clientdb/prisma";
import { invoices, invoicesSql } from "./invoices";

const PG_URL = process.env.CLIENTDB_TEST_PG;
const describePg = PG_URL ? describe : describe.skip;

describePg("field options on Prisma-managed tables", () => {
  const name = `clientdb_inv_${Math.random().toString(36).slice(2, 10)}`;
  let client: pg.Client;

  beforeAll(async () => {
    const admin = new pg.Client({ connectionString: PG_URL });
    await admin.connect();
    await admin.query(`CREATE DATABASE ${name}`);
    await admin.end();
    const url = new URL(PG_URL!);
    url.pathname = `/${name}`;
    client = new pg.Client({ connectionString: url.toString() });
    await client.connect();
    for (const statement of invoicesSql) await client.query(statement);
  });

  afterAll(async () => {
    await client?.end();
    const admin = new pg.Client({ connectionString: PG_URL });
    await admin.connect();
    await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
    await admin.end();
  });

  it("leaves generated columns to the database and returns the row as stored, decimals as strings", async () => {
    const schema = fromPrisma(invoices);
    const tables = new ExternalTables(schema, storageOf(schema) as ExternalMapping);
    const id = generateId();
    const stored = await tables.insert(client, "default", "invoice", { id, number: null, reference: null, total: "49", code: "A-1" }, 1, ["g"]);
    expect(stored).toEqual({ id, number: 1, reference: "R-1", total: "49.00", code: "A-1" });
    const second = await tables.insert(client, "default", "invoice", { id: generateId(), number: null, reference: null, total: "0.1", code: "A-2" }, 2, ["g"]);
    expect(second).toMatchObject({ number: 2, reference: "R-2", total: "0.10" });
    expect((await tables.snapshot(client, "default", "invoice", id))?.row).toEqual(stored);
    expect((await tables.selectByGroups(client, "default", "invoice", ["g"], { field: "code", values: ["A-2"] })).map((record) => record.row.number)).toEqual([2]);
  });
});
