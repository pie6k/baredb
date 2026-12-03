import pg from "pg";
import { afterEach, expect, it } from "vitest";
import { issuesSchema } from "@clientdb/fixtures";
import { generateId } from "@clientdb/schema";
import { connectClient, createEngine, createSession } from "@clientdb/server";
import { issuesPermissions } from "./issuesPermissions";
import { describePg, freshEngine } from "./pg";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

async function seedTenant(engine: ReturnType<typeof createEngine>, tenant: string) {
  const user = generateId();
  const team = generateId();
  await engine.systemWrite([
    { type: "create", model: "user", id: user, data: { id: user, name: `${tenant} user` } },
    { type: "create", model: "team", id: team, data: { id: team, name: `${tenant} team` } },
    { type: "create", model: "teamMember", id: generateId(), data: { id: generateId(), userId: user, teamId: team, role: "admin" } },
    ...[1, 2].map((i) => {
      const id = generateId();
      return { type: "create" as const, model: "issue", id, data: { id, teamId: team, title: `${tenant} issue ${i}`, hidden: false, assigneeId: null, updatedAt: i, archivedAt: null, archivedBy: null } };
    }),
  ], { tenant });
  return { user, team };
}

describePg("row-level security tenant guard", () => {
  it("confines every engine query to its tenant when running as a non-superuser role", async () => {
    // Install (as the owner) with RLS policies; superusers bypass RLS, so the app runs as its own role.
    const env = await freshEngine(issuesSchema, issuesPermissions, { rowLevelSecurity: true });
    cleanups.push(env.close);
    await env.engine.stop();
    await env.engine.setup();
    const db = (await env.pool.query(`SELECT current_database() AS d`)).rows[0].d as string;
    await env.pool.query(`DO $$ BEGIN IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'clientdb_app') THEN CREATE ROLE clientdb_app LOGIN PASSWORD 'app' NOBYPASSRLS; END IF; END $$`);
    await env.pool.query(`GRANT ALL ON ALL TABLES IN SCHEMA public TO clientdb_app`);
    await env.pool.query(`GRANT ALL ON ALL SEQUENCES IN SCHEMA public TO clientdb_app`);
    await env.pool.query(`GRANT USAGE ON SCHEMA clientdb TO clientdb_app`);
    await env.pool.query(`GRANT ALL ON ALL TABLES IN SCHEMA clientdb TO clientdb_app`);
    await env.pool.query(`GRANT ALL ON ALL SEQUENCES IN SCHEMA clientdb TO clientdb_app`);
    const url = new URL(process.env.CLIENTDB_TEST_PG!);
    url.username = "clientdb_app";
    url.password = "app";
    url.pathname = `/${db}`;
    const appPool = new pg.Pool({ connectionString: url.toString(), max: 6 });
    cleanups.push(() => appPool.end());
    const app = createEngine({ schema: issuesSchema, permissions: issuesPermissions, database: appPool, rowLevelSecurity: true });
    await app.start();
    cleanups.push(() => app.stop());

    const a = await seedTenant(app, "tenant-a");
    const b = await seedTenant(app, "tenant-b");
    await app.idle();

    // The guard itself: a query without a tenant filter only sees the transaction's tenant.
    const client = await appPool.connect();
    try {
      await client.query("BEGIN");
      await client.query(`SELECT set_config('clientdb.tenant', 'tenant-a', true)`);
      expect((await client.query(`SELECT title FROM m_issue ORDER BY title`)).rows.map((r) => r.title)).toEqual(["tenant-a issue 1", "tenant-a issue 2"]);
      await expect(
        client.query(`INSERT INTO m_team (tenant_id, id, name) VALUES ('tenant-b', $1, 'smuggled')`, [generateId()]),
      ).rejects.toThrow(/row-level security/);
      await client.query("ROLLBACK");
      await client.query("BEGIN");
      expect((await client.query(`SELECT count(*)::int AS n FROM m_issue`)).rows[0].n).toBe(0);
      await client.query("ROLLBACK");
    } finally {
      client.release();
    }

    // The whole sync path works under RLS and stays within the tenant.
    const alice = await connectClient(app, { schema: issuesSchema, tenant: "tenant-a", viewer: a.user });
    expect(alice.db.issue.all.map((i) => i.title).sort()).toEqual(["tenant-a issue 1", "tenant-a issue 2"]);
    alice.db.issue.create({ teamId: a.team, title: "tenant-a issue 3" });
    await app.idle();
    expect(alice.db.$pendingCount).toBe(0);
    const partial = await app.partial(createSession(a.user, { tenant: "tenant-a" }), "issue", null, undefined);
    expect(partial.actions.filter((action) => action.type === "upsert" && action.model === "issue")).toHaveLength(3);
    // A viewer of tenant B asking tenant A's data gets nothing (no tokens there).
    expect(await app.partial(createSession(b.user, { tenant: "tenant-a" }), "issue", null, undefined)).toMatchObject({ actions: [], covered: [{ model: "issue", field: null, key: null }] });
  });
});
