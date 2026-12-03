import type { PoolClient } from "pg";
import { afterEach, expect, it } from "vitest";
import { createSchema, model, t } from "@clientdb/schema";
import { defineModelRules, definePermissions, defineRule } from "@clientdb/server";
import { describePg, freshEngine } from "./pg";

const user = model({ name: t.string() }, { load: "eager" });
const team = model({ name: t.string() }, { load: "eager" });
const membership = model({ team: t.belongsTo("team", { inverse: "memberships" }), user: t.belongsTo("user", { inverse: "memberships" }) }, { load: "eager" });
const project = model({ team: t.belongsTo("team", { inverse: "projects" }), name: t.string() }, { load: "eager" });
const task = model({ project: t.belongsTo("project", { inverse: "tasks" }), title: t.string() }, { load: "eager" });
const schema = createSchema({ user, team, membership, project, task }, { viewer: "user" });

const isMember = defineRule(schema, "team", (row, $) => row.memberships.some((member) => member.userId.is($.viewer.id)));

const permissions = definePermissions(schema, [
  defineModelRules(schema, "user", { read: (row, $) => row.id.is($.viewer.id) }),
  defineModelRules(schema, "team", { read: (row) => isMember(row) }),
  defineModelRules(schema, "membership", { read: (row) => isMember(row.team) }),
  defineModelRules(schema, "project", { read: (row, $) => $.canRead(row.team) }),
  defineModelRules(schema, "task", { read: (row, $) => $.canRead(row.project) }),
]);

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

describePg("drain prefetch", () => {
  it("reads a batch's rows and the parents their readers walk with one query per model and level", async () => {
    const env = await freshEngine(schema, permissions);
    cleanups.push(env.close);
    await env.engine.stop();
    const engine = env.another(permissions);
    await engine.systemWrite([
      ...["red", "blue"].map((id) => ({ type: "create" as const, model: "team", id, data: { id, name: id } })),
      ...Array.from({ length: 4 }, (_, index) => ({ type: "create" as const, model: "project", id: `p${index}`, data: { id: `p${index}`, teamId: index % 2 ? "red" : "blue", name: `P${index}` } })),
    ]);
    await engine.sequenceNow();
    await engine.systemWrite(Array.from({ length: 40 }, (_, index) => ({ type: "create" as const, model: "task", id: `t${index}`, data: { id: `t${index}`, projectId: `p${index % 4}`, title: `T${index}` } })));

    const reads = new Map<string, number>();
    const connect = engine.pool.connect.bind(engine.pool);
    (engine.pool as { connect: () => Promise<PoolClient> }).connect = async () => {
      const client = await connect();
      const query = client.query.bind(client) as (...args: unknown[]) => unknown;
      (client as unknown as { query: (...args: unknown[]) => unknown }).query = (...args: unknown[]) => {
        const text = typeof args[0] === "string" ? args[0] : "";
        const table = /^SELECT .* FROM "?(m_\w+)"?/s.exec(text)?.[1];
        if (table) reads.set(table, (reads.get(table) ?? 0) + 1);
        return query(...args);
      };
      return client;
    };
    try {
      await engine.sequenceNow();
    } finally {
      (engine.pool as { connect: unknown }).connect = connect;
    }
    expect(Object.fromEntries(reads)).toEqual({ m_task: 1, m_project: 1, m_team: 1 });
    const logged = await env.pool.query(`SELECT count(*)::int AS n FROM clientdb.log WHERE action->>'kind' = 'row' AND action->>'model' = 'task'`);
    expect(logged.rows[0].n).toBe(40);
  });
});
