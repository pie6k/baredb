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

describePg("a process still serving the previous rules after another ran migrate()", () => {
  it("refuses writes instead of routing them with the old rules", async () => {
    const { old, next, ids, pool } = await deploy();
    expect(await old.servingProblem()).toBeNull();
    await next.migrate();

    const license = newLicense(ids.studioPlan, ids.max);
    await expect(old.systemWrite([license.operation])).rejects.toBeInstanceOf(Unavailable);
    expect((await pool.query(`SELECT 1 FROM "m_license" WHERE id = $1`, [license.id])).rowCount).toBe(0);
    expect(await old.servingProblem()).toMatch(/permission rules changed/);

    await next.systemWrite([license.operation]);
    const stored = await pool.query(`SELECT _groups FROM "m_license" WHERE id = $1`, [license.id]);
    expect(stored.rows[0]._groups).toEqual((await next.sessionGroups(createSession(ids.max))).filter((group) => stored.rows[0]._groups.includes(group)));
  });

  it("refuses to compute a session's groups with the old rules", async () => {
    const { old, next, ids } = await deploy();
    await next.migrate();
    await expect(old.sessionGroups(createSession(ids.olga))).rejects.toBeInstanceOf(Unavailable);
    await expect(old.connect({ session: createSession(ids.olga), clientId: "olga", send: () => {} })).rejects.toBeInstanceOf(Unavailable);
  });

  it("migrate() waits for writes routing with the old rules to commit, then re-routes their rows", async () => {
    const { old, next, ids, pool } = await deploy();
    const license = newLicense(ids.studioPlan, ids.max);
    let committed = false;
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    // A write of the old process, held open between routing (with the old rules) and commit.
    const writing = old.withTenant("default", async (client) => {
      await old.assertServingPlan(client, { forWrite: true });
      await client.query(`INSERT INTO "m_license" (tenant_id, id, "subscriptionId", "assigneeId", key, _revision, _groups) VALUES ('default', $1, $2, $3, 'K', 1, '{stale}')`, [license.id, ids.studioPlan, ids.max]);
      await held;
      committed = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    const migrating = next.migrate().then(() => committed);
    await new Promise((resolve) => setTimeout(resolve, 200));
    release();
    await writing;
    expect(await migrating).toBe(true);
    const stored = await pool.query(`SELECT _groups FROM "m_license" WHERE id = $1`, [license.id]);
    expect(stored.rows[0]._groups).not.toEqual(["stale"]);
  });
});
