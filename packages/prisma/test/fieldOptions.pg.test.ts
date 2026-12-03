import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { compareFieldValues, rowMatcher, type QueryCondition, type QueryCursor, type QueryOrder } from "@clientdb/core";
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
    const stored = await tables.insert(client, "default", "invoice", { id, number: null, reference: null, total: "49", code: "A-1" }, 1, { groups: ["g"], fieldReaders: {} });
    expect(stored).toEqual({ id, number: 1, reference: "R-1", total: "49.00", code: "A-1" });
    const second = await tables.insert(client, "default", "invoice", { id: generateId(), number: null, reference: null, total: "0.1", code: "A-2" }, 2, { groups: ["g"], fieldReaders: {} });
    expect(second).toMatchObject({ number: 2, reference: "R-2", total: "0.10" });
    expect((await tables.snapshots(client, "default", "invoice", [id, "missing"])).get(id)?.row).toEqual(stored);
    const many = await tables.getMany(client, "default", "invoice", [String(second.id), id, "missing"], "update");
    expect([...many.keys()].sort()).toEqual([id, String(second.id)].sort());
    expect(many.get(id)).toMatchObject({ row: stored, revision: 1, groups: ["g"] });
    expect((await tables.selectByGroups(client, "default", "invoice", ["g"], { field: "code", values: ["A-2"] })).map((record) => record.row.number)).toEqual([2]);
  });

  it("answers server queries like the client's evaluator: text operators (% and _ literal, insensitive), decimals, order and cursors", async () => {
    const schema = fromPrisma(invoices);
    const meta = schema.meta.invoice!;
    const tables = new ExternalTables(schema, storageOf(schema) as ExternalMapping);
    let revision = 10;
    for (const [code, total] of [["50%_off", "9.5"], ["50 percent", "10"], ["a_b", "100"], ["AxB", "2.25"], ["Ann", "10.00"], ["ann-2", "75"], ["ANNE", "0.5"]] as const) {
      await tables.insert(client, "default", "invoice", { id: generateId(), number: null, reference: null, total, code }, revision++, { groups: ["g"], fieldReaders: {} });
    }
    await tables.insert(client, "default", "invoice", { id: generateId(), number: null, reference: null, total: "1", code: "elsewhere-ann" }, revision++, { groups: ["other"], fieldReaders: {} });
    const visible = (await tables.selectByGroups(client, "default", "invoice", ["g"])).map((record) => record.row);
    const conditions: QueryCondition[][] = [
      [{ field: "code", op: "contains", value: "%" }],
      [{ field: "code", op: "contains", value: "_" }],
      [{ field: "code", op: "startsWith", value: "50%" }],
      [{ field: "code", op: "contains", value: "ann", mode: "insensitive" }],
      [{ field: "code", op: "endsWith", value: "B", mode: "insensitive" }],
      [{ field: "code", op: "gt", value: "B" }],
      [{ field: "total", op: "gte", value: "10" }],
      [{ field: "total", op: "in", value: ["10", "0.50"] }],
      [{ field: "total", op: "is", value: "10" }],
    ];
    const orders: (QueryOrder | null)[] = [null, ["code", "asc"], ["total", "desc"], ["number", "asc"]];
    for (const where of conditions) {
      for (const orderBy of orders) {
        const matches = rowMatcher(meta, where);
        const field = orderBy ? orderBy[0] : "id";
        const expected = visible
          .filter((row) => matches(meta.fieldNames.map((name) => row[name])))
          .sort((left, right) => {
            const order = compareFieldValues(meta.fields[field]!.kind, left[field], right[field]);
            if (order !== 0 && orderBy) return orderBy[1] === "desc" ? -order : order;
            return String(left.id) < String(right.id) ? -1 : String(left.id) > String(right.id) ? 1 : 0;
          })
          .map((row) => row.id);
        const answered: unknown[] = [];
        let after: QueryCursor | null = null;
        for (let page = 0; page < 20; page++) {
          const records = await tables.query(client, "default", "invoice", ["g"], { where, orderBy, after, limit: 3 });
          answered.push(...records.slice(0, 2).map((record) => record.row.id));
          if (records.length <= 2) break;
          const last = records[1]!.row;
          after = { value: orderBy ? last[orderBy[0]]! : String(last.id), id: String(last.id) };
        }
        expect(answered, JSON.stringify({ where, orderBy })).toEqual(expected);
      }
    }
  });
});
