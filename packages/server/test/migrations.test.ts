import { afterEach, expect, it } from "vitest";
import { agencySchema, issuesModels, issuesSchema } from "@clientdb/fixtures";
import { createSchema, generateId, model, t } from "@clientdb/schema";
import { connectClient, createFetchHandler, defineModelRules, definePermissions, MemoryData, migration, RuleInterpreter, type SyncEngine } from "@clientdb/server";
import { makeAgencyPermissions } from "./agency";
import { issuesPermissions } from "./issuesPermissions";
import { describePg, freshEngine } from "./pg";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function seedIssues(engine: SyncEngine, tenant: string, issues = 3) {
  const ids = { alice: generateId(), bob: generateId(), team: generateId(), issues: [] as string[] };
  const operations = [
    { type: "create" as const, model: "user", id: ids.alice, data: { id: ids.alice, name: "Alice" } },
    { type: "create" as const, model: "user", id: ids.bob, data: { id: ids.bob, name: "Bob" } },
    { type: "create" as const, model: "team", id: ids.team, data: { id: ids.team, name: "T" } },
    { type: "create" as const, model: "teamMember", id: generateId(), data: { id: generateId(), userId: ids.alice, teamId: ids.team, role: "admin" } },
    { type: "create" as const, model: "teamMember", id: generateId(), data: { id: generateId(), userId: ids.bob, teamId: ids.team, role: "member" } },
  ];
  for (let i = 0; i < issues; i++) {
    const id = generateId();
    ids.issues.push(id);
    operations.push({ type: "create" as const, model: "issue", id, data: { id, teamId: ids.team, title: `Issue ${i}`, hidden: false, assigneeId: null, updatedAt: i, archivedAt: null, archivedBy: null } } as never);
  }
  await engine.systemWrite(operations, { tenant });
  await engine.idle();
  return ids;
}

describePg("migrations", () => {
  it("applies pending migrations once, in order, and rolls back failures", async () => {
    const env = await freshEngine(issuesSchema, issuesPermissions);
    cleanups.push(env.close);
    const calls: number[] = [];
    const m1 = migration(1, { name: "index", sql: `CREATE INDEX IF NOT EXISTS issue_title ON m_issue (title)` });
    const m2 = migration(2, { name: "noop", run: async () => void calls.push(2) });
    const first = await env.another(issuesPermissions, { migrations: [m2, m1] }).migrate();
    expect(first.applied).toEqual([1, 2]);
    const again = await env.another(issuesPermissions, { migrations: [m1, m2] }).migrate();
    expect(again.applied).toEqual([]);
    expect(calls).toEqual([2]);
    const failing = migration(3, { sql: [`CREATE TABLE half_done (id int)`, `SELECT * FROM missing_table`] });
    await expect(env.another(issuesPermissions, { migrations: [m1, m2, failing] }).migrate()).rejects.toThrow(/Migration 3 failed/);
    const halfDone = await env.pool.query(`SELECT to_regclass('half_done') AS t`);
    expect(halfDone.rows[0].t).toBeNull();
  });

  it("refuses to boot when the schema changed without a migration", async () => {
    const env = await freshEngine(issuesSchema, issuesPermissions);
    cleanups.push(env.close);
    await env.engine.migrate();
    const changed = createSchema({ ...issuesModels, user: model({ name: t.string(), avatar: t.string().nullable() }, { load: "eager" }) }) as unknown as typeof issuesSchema;
    const { createEngine, defineModelRules, definePermissions } = await import("@clientdb/server");
    // A deploy rebuilds the rules from the new schema; the engine takes its schema from them.
    const permissions = definePermissions(changed, [defineModelRules(changed, "user", { read: (user, $) => user.id.is($.viewer.id) })], { strict: false });
    expect(() => createEngine({ schema: changed, permissions: issuesPermissions as never, database: env.pool })).toThrow(/isn't the schema the permissions were made from/);
    const next = createEngine({ permissions, database: env.pool });
    await expect(next.migrate()).rejects.toThrow(/Schema changed without a migration: addField user.avatar/);
    const withMigration = createEngine({ permissions, database: env.pool, migrations: [migration(1, { sql: `ALTER TABLE m_user ADD COLUMN IF NOT EXISTS avatar text` })] });
    await expect(withMigration.migrate()).resolves.toMatchObject({ applied: [1] });
  });

  it("migrationPlan() reports what migrate() would do and applies nothing", async () => {
    const env = await freshEngine(issuesSchema, issuesPermissions);
    cleanups.push(env.close);
    await seedIssues(env.engine, "plan", 2);
    expect(await env.engine.migrationPlan()).toEqual({
      firstRun: false,
      pending: [],
      changes: [],
      refusal: null,
      rerouted: [],
      untracked: {},
      viewersRecomputed: false,
      resync: [],
      triggers: { missing: [], unmapped: [] },
      prune: null,
    });

    const changed = createSchema({ ...issuesModels, user: model({ name: t.string(), avatar: t.string().nullable() }, { load: "eager" }) }) as unknown as typeof issuesSchema;
    const permissions = definePermissions(changed, [defineModelRules(changed, "user", { read: (user, $) => user.id.is($.viewer.id) })], { strict: false });
    const { createEngine } = await import("@clientdb/server");
    const stored = async () => {
      return (await env.pool.query(`SELECT snapshot, plan FROM clientdb_schema`)).rows;
    };
    const before = await stored();
    const refused = await createEngine({ permissions, database: env.pool }).migrationPlan();
    expect(refused).toMatchObject({ changes: [{ kind: "addField", model: "user", field: "avatar" }], refusal: "Schema changed without a migration: addField user.avatar" });
    expect(refused.rerouted).toEqual(expect.arrayContaining(["user", "issue"]));

    const avatar = migration(1, { name: "avatar", sql: `ALTER TABLE m_user ADD COLUMN IF NOT EXISTS avatar text`, resync: ["user"] });
    const planned = await createEngine({ permissions, database: env.pool, migrations: [avatar], retention: { log: "1h" } }).migrationPlan();
    expect(planned).toMatchObject({ pending: [{ version: 1, name: "avatar" }], refusal: null, resync: ["user"], prune: { logEntries: 0, transactions: 0 } });
    expect(await stored()).toEqual(before);
    expect((await env.pool.query(`SELECT count(*)::int AS n FROM clientdb_migrations`)).rows[0].n).toBe(0);
    expect((await env.pool.query(`SELECT to_regclass('m_user') IS NOT NULL AS exists, (SELECT count(*)::int FROM information_schema.columns WHERE table_name = 'm_user' AND column_name = 'avatar') AS avatar`)).rows[0]).toEqual({ exists: true, avatar: 0 });
  });

  it("migrationPlan() on a database clientdb never ran on: without its tables, and with its tables created empty by the app's own migrations", async () => {
    const { createEngine } = await import("@clientdb/server");
    const env = await freshEngine(issuesSchema, issuesPermissions);
    cleanups.push(env.close);
    const empty = await env.pool.query(`SELECT current_database() AS name`);
    const database = `${empty.rows[0].name}_untouched`;
    await env.pool.query(`CREATE DATABASE ${database}`);
    const url = new URL(process.env.CLIENTDB_TEST_PG!);
    url.pathname = `/${database}`;
    const pg = (await import("pg")).default;
    const pool = new pg.Pool({ connectionString: url.toString(), max: 2 });
    cleanups.push(async () => {
      await pool.end();
      await env.pool.query(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`);
    });
    const untouched = createEngine({ permissions: issuesPermissions, database: pool, retention: { log: "1h", archived: "30d" } });
    expect(await untouched.migrationPlan()).toMatchObject({ firstRun: true, refusal: null, prune: { logEntries: 0, transactions: 0, archived: {} } });

    // The engine's tables exist (an app's migration created them), but clientdb never wrote a row.
    await untouched.install();
    await pool.query(`DELETE FROM clientdb_head`);
    expect(await untouched.migrationPlan()).toMatchObject({ firstRun: true, refusal: null, prune: { logEntries: 0, transactions: 0 } });
    await untouched.migrate();
    expect(await untouched.migrationPlan()).toMatchObject({ firstRun: false, refusal: null });
  });

  it("bulk changes reach clients as per-row actions below the threshold and as an invalidation above it", async () => {
    const env = await freshEngine(issuesSchema, issuesPermissions, { resyncInvalidateThreshold: 5 });
    cleanups.push(env.close);
    const tenant = "bulk";
    const ids = await seedIssues(env.engine, tenant, 3);
    const bob = await connectClient(env.engine, { schema: issuesSchema, tenant: tenant, viewer: ids.bob });

    await env.pool.query(`UPDATE m_issue SET title = upper(title) WHERE tenant_id = $1`, [tenant]);
    expect(await env.engine.resync("issue", { tenant })).toEqual({ rows: 3, mode: "rows" });
    await env.engine.idle();
    expect(bob.db.issue.all.map((i) => i.title).sort()).toEqual(["ISSUE 0", "ISSUE 1", "ISSUE 2"]);

    // Above the threshold: one invalidation; the client re-fetches and reconciles (deleted rows vanish).
    for (let i = 0; i < 4; i++) {
      const id = generateId();
      await env.pool.query(`INSERT INTO m_issue (tenant_id, id, "teamId", title, hidden, "assigneeId", "updatedAt", "archivedAt", "archivedBy", _revision, _groups) VALUES ($1, $2, $3, $4, false, NULL, 0, NULL, NULL, 0, '{}')`, [tenant, id, ids.team, `Bulk ${i}`]);
    }
    await env.pool.query(`DELETE FROM m_issue WHERE tenant_id = $1 AND id = $2`, [tenant, ids.issues[0]]);
    expect(await env.engine.resync("issue", { tenant })).toMatchObject({ mode: "invalidate" });
    await env.engine.idle();
    const start = Date.now();
    while (bob.db.issue.count !== 6 && Date.now() - start < 3000) await new Promise((r) => setTimeout(r, 10));
    expect(bob.db.issue.count).toBe(6);
    expect(bob.db.issue.get(ids.issues[0]!)).toBeUndefined();

    // Without a model: every synced model.
    await env.pool.query(`UPDATE m_team SET name = 'RENAMED' WHERE tenant_id = $1`, [tenant]);
    expect(await env.engine.resync(undefined, { tenant })).toMatchObject({ mode: "invalidate" });
    await env.engine.idle();
    const renamed = Date.now();
    while (bob.db.team.get(ids.team)?.name !== "RENAMED" && Date.now() - renamed < 3000) await new Promise((r) => setTimeout(r, 10));
    expect(bob.db.team.get(ids.team)?.name).toBe("RENAMED");
    // @ts-expect-error an unknown model is a runtime error too
    await expect(env.engine.resync("nope")).rejects.toThrow(/Unknown model "nope"/);
    // Engine-owned tables never hold untracked rows.
    expect(await env.engine.untracked()).toEqual([]);
    expect((await env.engine.migrate()).reconciled).toEqual({});
  });

  it("agency 15: a permission-rule change re-routes rows online; reconnecting clients converge to the new rules", async () => {
    const v1 = makeAgencyPermissions();
    const v2 = makeAgencyPermissions({ restrictedVisibleToTeam: true });
    const env = await freshEngine(agencySchema, v1);
    cleanups.push(env.close);
    await env.engine.migrate();
    const tenant = "deploy";
    const m = { lead: generateId(), member: generateId(), outsider: generateId(), admin: generateId() };
    const team = generateId();
    const project = generateId();
    const restricted = generateId();
    await env.engine.systemWrite([
      ...Object.entries(m).map(([name, id]) => ({ type: "create" as const, model: "member", id, data: { id, name, role: name === "admin" ? "admin" : "staff", status: "active", orgId: null } })),
      { type: "create" as const, model: "team", id: team, data: { id: team, name: "Eng", visibility: "private" } },
      { type: "create" as const, model: "teamMembership", id: generateId(), data: { id: generateId(), teamId: team, memberId: m.lead, role: "lead" } },
      { type: "create" as const, model: "teamMembership", id: generateId(), data: { id: generateId(), teamId: team, memberId: m.member, role: "member" } },
      { type: "create" as const, model: "project", id: project, data: { id: project, teamId: team, name: "P", publicLink: false, archivedAt: null, archivedBy: null } },
      { type: "create" as const, model: "task", id: restricted, data: { id: restricted, projectId: project, title: "Restricted", sensitivity: "restricted", clientVisible: false, assigneeId: null, updatedAt: 0, archivedAt: null, archivedBy: null } },
    ], { tenant });
    await env.engine.idle();
    const clients = await Promise.all(Object.values(m).map((viewerId) => connectClient(env.engine, { schema: agencySchema, tenant: tenant, viewer: viewerId })));
    const [lead, member, outsider] = clients;
    expect(lead!.db.task.get(restricted)).toBeDefined();
    expect(member!.db.task.get(restricted)).toBeUndefined();

    // Deploy: clients drop, the new server version migrates (re-route) and serves; clients reconnect.
    for (const c of clients) c.disconnect();
    await env.engine.stop();
    const next = env.another(v2);
    const result = await next.migrate();
    expect(result.rerouted).toContain("task");
    // Only models whose routes (or the group kinds they use) changed are re-routed.
    for (const untouched of ["member", "team", "teamMembership", "project", "clientOrg"]) expect(result.rerouted).not.toContain(untouched);
    await next.start();
    await next.idle();
    for (const c of clients) await c.reconnect(next);
    await next.idle();
    expect(member!.db.task.get(restricted)?.title).toBe("Restricted");
    expect(outsider!.db.task.get(restricted)).toBeUndefined();

    // Every client matches the v2 oracle for tasks.
    const data = new MemoryData();
    for (const name of Object.keys(agencySchema.meta)) {
      const meta = agencySchema.meta[name as keyof typeof agencySchema.meta];
      const rows = await env.pool.query(`SELECT * FROM "m_${name}" WHERE tenant_id = $1`, [tenant]);
      for (const r of rows.rows) data.put(name, Object.fromEntries(meta.fieldNames.map((f) => [f, r[f] ?? null])));
    }
    const oracle = new RuleInterpreter(v2, data);
    for (const [i, viewerId] of Object.values(m).entries()) {
      const expected = [];
      for (const row of data.all("task")) if (await oracle.canRead("task", row, { id: viewerId })) expected.push(row.id);
      expect(clients[i]!.db.task.includeArchived().all.map((x) => x.id).sort()).toEqual(expected.sort());
    }
  });
  it("refuses to serve until engine.migrate() has run for the current schema and rules", async () => {
    const env = await freshEngine(issuesSchema, issuesPermissions);
    cleanups.push(env.close);
    const ids = await seedIssues(env.engine, "default");
    const bootstrap = async (engine: SyncEngine) => {
      const response = await createFetchHandler(engine, { session: () => ({ viewer: ids.alice }) })(new Request("http://app/api/sync/bootstrap"));
      // Drain the stream: an unread bootstrap keeps its read transaction open.
      return { status: response.status, body: await response.text() };
    };
    expect((await bootstrap(env.engine)).status).toBe(200);

    // A deploy with changed rules: the new engine refuses until it is migrated.
    const changed = definePermissions(issuesSchema, [defineModelRules(issuesSchema, "user", { read: (user, $) => user.id.is($.viewer.id) })], { strict: false });
    const next = env.another(changed);
    const errors: unknown[] = [];
    const original = console.error;
    console.error = (message: unknown) => void errors.push(message);
    try {
      const refused = await bootstrap(next);
      expect(refused.status).toBe(503);
      expect(JSON.parse(refused.body)).toMatchObject({ code: "NotMigrated", message: expect.stringMatching(/permission rules changed .*engine\.migrate\(\)/) });
      expect(String(errors[0])).toMatch(/refusing to serve clients/);
    } finally {
      console.error = original;
    }
    await next.migrate();
    expect((await bootstrap(next)).status).toBe(200);
  });
});
