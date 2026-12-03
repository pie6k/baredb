import { afterEach, expect, it } from "vitest";
import { generateId } from "@clientdb/schema";
import { Unavailable, createSession, defineModelRules, definePermissions } from "@clientdb/server";
import { framecastPermissions, framecastSchema, seedFramecast } from "./framecast";
import { describePg, freshEngine } from "./pg";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** The next release: licenses are readable by their assignee only. */
const nextPermissions = definePermissions(
  framecastSchema,
  [
    defineModelRules(framecastSchema, "user", {
      read: (row, $) => {
        return row.id.is($.viewer.id);
      },
    }),
    defineModelRules(framecastSchema, "license", {
      read: (row, $) => {
        return row.assigneeId.is($.viewer.id);
      },
    }),
  ],
  { strict: false },
);

async function deploy() {
  const env = await freshEngine(framecastSchema, framecastPermissions);
  cleanups.push(env.close);
  const ids = await seedFramecast(env.engine);
  await env.engine.sequenceNow();
  const old = env.engine;
  const next = env.another(nextPermissions);
  return { ...env, ids, old, next };
}

const newLicense = (subscriptionId: string, assigneeId: string) => {
  const id = generateId();
  return { id, operation: { type: "create" as const, model: "license", id, data: { id, subscriptionId, assigneeId, key: `KEY-${id}` } } };
};

const licenseReaders = async (pool: { query: (text: string, values: unknown[]) => Promise<{ rows: { action: { readers: string[][] } }[] }> }, id: string) => {
  const logged = await pool.query(`SELECT action FROM clientdb.log WHERE action->>'kind' = 'row' AND action->>'model' = 'license' AND action->>'id' = $1`, [id]);
  return logged.rows.map((row) => row.action.readers);
};

describePg("a process still serving the previous rules after another ran migrate()", () => {
  it("refuses writes instead of checking them with the old rules", async () => {
    const { old, next, ids, pool } = await deploy();
    expect(await old.servingProblem()).toBeNull();
    await next.migrate();

    const license = newLicense(ids.studioPlan, ids.max);
    await expect(old.systemWrite([license.operation])).rejects.toBeInstanceOf(Unavailable);
    expect((await pool.query(`SELECT 1 FROM "m_license" WHERE id = $1`, [license.id])).rowCount).toBe(0);
    expect(await old.servingProblem()).toMatch(/other permission rules/);

    await next.systemWrite([license.operation]);
    await next.sequenceNow();
    expect(await licenseReaders(pool, license.id)).toEqual([[[`user|${ids.max}`]]]);
  });

  it("refuses to serve sessions, and never brings its rules back", async () => {
    const { old, next, ids, pool } = await deploy();
    await next.migrate();
    await expect(old.connect({ session: createSession(ids.olga), clientId: "olga", send: () => {} })).rejects.toBeInstanceOf(Unavailable);
    expect(await old.servingProblem()).not.toBeNull();
    const served = await pool.query(`SELECT hash FROM clientdb.plan WHERE id = 1`);
    expect(served.rows[0].hash).toBe(next.plan.hash);
  });

  it("stops draining once another ran migrate(); what it captured drains with the new rules", async () => {
    const { old, next, ids, pool } = await deploy();
    const license = newLicense(ids.studioPlan, ids.max);
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    // A write of the old process, checked with the old rules and held open until after the migration.
    const writing = old.withTenant("default", async (client) => {
      await old.assertServingPlan(client);
      await client.query(`INSERT INTO "m_license" (tenant_id, id, "subscriptionId", "assigneeId", key) VALUES ('default', $1, $2, $3, 'K')`, [license.id, ids.studioPlan, ids.max]);
      await held;
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    const migrating = next.migrate();
    await new Promise((resolve) => setTimeout(resolve, 100));
    release();
    await writing;
    await migrating;
    await expect(old.sequenceNow()).rejects.toBeInstanceOf(Unavailable);
    await next.sequenceNow();
    // The old process may drain it before the migration commits; the plan entry after it then revalidates clients.
    const logged = await pool.query(
      `SELECT position, action FROM clientdb.log WHERE action->>'kind' = 'plan' OR (action->>'model' = 'license' AND action->>'id' = $1) ORDER BY position`,
      [license.id],
    );
    const kinds = logged.rows.map((row) => row.action.kind);
    expect(kinds).toContain("row");
    const plan = kinds.lastIndexOf("plan");
    expect(plan).toBeGreaterThanOrEqual(0);
    for (const row of logged.rows.slice(plan + 1)) expect(row.action.readers).toEqual([[`user|${ids.max}`]]);
  });
});
