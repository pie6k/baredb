import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { generateId } from "@clientdb/schema";
import { createEngine, NativeTables, type SyncEngine } from "@clientdb/server";
import { sharekitPermissions, sharekitSchema, type SharekitSchema } from "./sharekit/sharekit";

const PG_URL = process.env.CLIENTDB_TEST_PG;
const describePg = PG_URL ? describe : describe.skip;

/** A schema from Prisma served from engine-owned tables, which have no columns for the fields it omits. */
describePg("a Prisma schema on engine-owned tables", () => {
  const name = `clientdb_nt_${Math.random().toString(36).slice(2, 10)}`;
  let pool: pg.Pool;
  let engine: SyncEngine<SharekitSchema>;

  beforeAll(async () => {
    const admin = new pg.Client({ connectionString: PG_URL });
    await admin.connect();
    await admin.query(`CREATE DATABASE ${name}`);
    await admin.end();
    const url = new URL(PG_URL!);
    url.pathname = `/${name}`;
    pool = new pg.Pool({ connectionString: url.toString(), max: 4 });
    engine = createEngine({ schema: sharekitSchema, permissions: sharekitPermissions, database: pool, tables: new NativeTables(sharekitSchema) });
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

  it("creates rows of models whose omitted fields Prisma's tables require", async () => {
    const team = generateId();
    const invite = generateId();
    await engine.systemWrite(
      [
        { type: "create", model: "team", id: team, data: { id: team, slug: "acme", name: "Acme" } },
        { type: "create", model: "teamInvite", id: invite, data: { id: invite, teamId: team, email: "eve@example.com", expiresAt: Date.now() + 60_000 } },
      ],
      { tenant: "default" },
    );
    const stored = await pool.query(`SELECT email FROM "m_teamInvite" WHERE id = $1`, [invite]);
    expect(stored.rows).toEqual([{ email: "eve@example.com" }]);
  });
});
