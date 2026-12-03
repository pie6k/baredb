import { afterEach, expect, it } from "vitest";
import { createSchema, model, t } from "@clientdb/schema";
import { defineModelRules, definePermissions, defineRule, Router } from "@clientdb/server";
import { PgAccess } from "../src/pg/access";
import type { Queryable } from "../src/pg/tables";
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
  defineModelRules(schema, "project", { read: (row) => isMember(row.team) }),
  defineModelRules(schema, "task", { read: (row) => isMember(row.project.team) }),
]);

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

describePg("routing prefetch", () => {
  it("loads what a page of rows' routes read with one query per step, and routes them the same", async () => {
    const env = await freshEngine(schema, permissions);
    cleanups.push(env.close);
    const engine = env.engine;
    await engine.systemWrite([
      ...["red", "blue"].map((id) => ({ type: "create" as const, model: "team", id, data: { id, name: id } })),
      ...Array.from({ length: 4 }, (_, index) => ({ type: "create" as const, model: "project", id: `p${index}`, data: { id: `p${index}`, teamId: index % 2 ? "red" : "blue", name: `P${index}` } })),
      ...Array.from({ length: 40 }, (_, index) => ({ type: "create" as const, model: "task", id: `t${index}`, data: { id: `t${index}`, projectId: `p${index % 4}`, title: `T${index}` } })),
    ]);
    const client = await env.pool.connect();
    cleanups.push(() => client.release());
    let queries = 0;
    const counting: Queryable = {
      query: (sql: string, params?: unknown[]) => {
        queries++;
        return client.query(sql, params);
      },
    } as Queryable;
    const ids = Array.from({ length: 40 }, (_, index) => `t${index}`);
    const rows = [...(await new PgAccess(client, schema, "default", false, engine.tables).getStoredMany("task", ids, false)).values()].map((record) => record.row);

    const access = new PgAccess(counting, schema, "default", false, engine.tables);
    const router = new Router(permissions, engine.plan, access);
    await router.prefetch("task", rows);
    expect(queries).toBe(2);
    const routings = [];
    for (const row of rows) routings.push(await router.route("task", row));
    expect(queries).toBe(2);

    const unprefetched = new Router(permissions, engine.plan, new PgAccess(client, schema, "default", false, engine.tables));
    for (const [index, row] of rows.entries()) expect(routings[index]).toEqual(await unprefetched.route("task", row));
  });
});
