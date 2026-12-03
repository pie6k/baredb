import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { declareClaim, generateId, storageOf } from "@clientdb/schema";
import { ExternalTables, createEngine, createSession, defineModelRules, definePermissions, type ExternalMapping, type SyncEngine } from "@clientdb/server";
import { fromPrisma } from "@clientdb/prisma";
import { engineTablesSql } from "./engineTables";
import { invoices, invoicesSql } from "./invoices";

const PG_URL = process.env.CLIENTDB_TEST_PG;
const describePg = PG_URL ? describe : describe.skip;

const $accounting = declareClaim("accounting");
const invoice = invoices.models[0];
const schema = fromPrisma({ ...invoices, models: [invoice, { ...invoice, name: "User", fields: [invoice.fields[0]] }] });
const permissions = definePermissions(schema, [
  defineModelRules(schema, "user", {
    read: (user, $) => {
      return user.id.is($.viewer.id);
    },
  }),
  defineModelRules(schema, "invoice", {
    read: () => {
      return $accounting;
    },
  }),
]);

/**
 * The database normalizes what it stores: `total` is numeric(10, 2), and a trigger the app owns fills `code` in
 * upper case. What the log and the row snapshot carry must be what the table holds, not what the write asked for.
 */
describePg("rows written through the engine to Prisma-managed tables", () => {
  const name = `clientdb_sv_${Math.random().toString(36).slice(2, 10)}`;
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
    for (const statement of invoicesSql.slice(0, 2)) await pool.query(statement);
    await pool.query(await engineTablesSql());
    await pool.query(`CREATE TABLE "User" (id text PRIMARY KEY)`);
    await pool.query(`
      CREATE FUNCTION upper_code() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN NEW.code := upper(NEW.code); RETURN NEW; END $$;
      CREATE TRIGGER upper_code BEFORE INSERT OR UPDATE ON "Invoice" FOR EACH ROW EXECUTE FUNCTION upper_code();
    `);
    engine = createEngine({ permissions, database: pool });
    await engine.migrate();
  }, 60_000);

  afterAll(async () => {
    await engine?.stop();
    await pool?.end();
    const admin = new pg.Client({ connectionString: PG_URL });
    await admin.connect();
    await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
    await admin.end();
  });

  const loggedRow = async (id: string) => {
    const log = await pool.query(`SELECT actions FROM clientdb_log ORDER BY sync_id DESC`);
    for (const { actions } of log.rows) {
      const action = (actions as { kind: string; id?: string; data?: Record<string, unknown> }[]).find((entry) => entry.kind === "row" && entry.id === id);
      if (action) return action.data;
    }
    return undefined;
  };
  const snapshot = async (id: string) => (await pool.query(`SELECT data FROM clientdb_row WHERE model = 'invoice' AND id = $1`, [id])).rows[0]?.data;
  const stored = async (id: string) => (await pool.query(`SELECT total::text, code FROM "Invoice" WHERE id = $1`, [id])).rows[0];

  it("logs and snapshots an update as the table stored it", async () => {
    const id = generateId();
    await engine.systemWrite([{ type: "create", model: "invoice", id, data: { id, number: null, reference: null, total: "49", code: "a-1" } }]);
    await engine.systemWrite([{ type: "update", model: "invoice", id, data: { total: "12.345", code: "b-2" } }]);
    await engine.sequenceNow();
    expect(await stored(id)).toEqual({ total: "12.35", code: "B-2" });
    expect(await loggedRow(id)).toMatchObject({ total: "12.35", code: "B-2" });
    expect(await snapshot(id)).toMatchObject({ total: "12.35", code: "B-2" });
  });

  it("ExternalTables.update returns the stored row and snapshots it", async () => {
    const tables = new ExternalTables(schema, storageOf(schema) as ExternalMapping);
    const id = generateId();
    await tables.insert(pool, "default", "invoice", { id, number: null, reference: null, total: "49", code: "d-4" }, 1, { groups: [], fieldReaders: {} });
    const updated = await tables.update(pool, "default", "invoice", id, { total: "12.345" }, 2);
    expect(updated).toMatchObject({ id, total: "12.35", code: "D-4" });
    expect(await snapshot(id)).toEqual(updated);
  });

  it("refuses to serve a tenant other than the default one: the mapped tables hold a single tenant's rows", async () => {
    const id = generateId();
    await engine.systemWrite([{ type: "create", model: "invoice", id, data: { id, number: null, reference: null, total: "5", code: "t-1" } }]);
    const acme = { ...createSession("user-1", { tenant: "acme" }), claims: ["accounting"] };
    const refusal = /tenant "acme".*external tables hold the rows of the default tenant only/;
    await expect(engine.mutate({ session: acme, clientId: "c" }, { clientId: "c", clientTransactionId: "t", operations: [{ type: "update", model: "invoice", id, data: { total: "6" } }] })).rejects.toThrow(refusal);
    await expect(engine.systemWrite([{ type: "update", model: "invoice", id, data: { total: "6" } }], { tenant: "acme" })).rejects.toThrow(refusal);
    await expect(engine.partialMany(acme, [{ model: "invoice", field: "id", key: id }])).rejects.toThrow(refusal);
    await expect(engine.connect({ session: acme, clientId: "c", send: () => {} })).rejects.toThrow(refusal);
    await expect(engine.changed({ invoice: [id] }, { tenant: "acme" })).rejects.toThrow(refusal);
    expect(await stored(id)).toMatchObject({ total: "5.00" });
  });

  it("logs and snapshots a create as the table stored it", async () => {
    const id = generateId();
    await engine.systemWrite([{ type: "create", model: "invoice", id, data: { id, number: null, reference: null, total: "1.005", code: "c-3" } }]);
    await engine.sequenceNow();
    expect(await stored(id)).toEqual({ total: "1.01", code: "C-3" });
    expect(await loggedRow(id)).toMatchObject({ total: "1.01", code: "C-3" });
    expect(await snapshot(id)).toMatchObject({ total: "1.01", code: "C-3" });
  });
});
