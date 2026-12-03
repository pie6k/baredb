import { afterEach, expect, it } from "vitest";
import { createSchema, generateId, model, t } from "@clientdb/schema";
import { connectClient, defineModelRules, definePermissions, defineRule } from "@clientdb/server";
import { describePg, freshEngine } from "./pg";

const user = model({ name: t.string() }, { load: "eager" });
const team = model({ owner: t.belongsTo("user", { inverse: "ownedTeams" }), name: t.string() }, { load: "eager" });
const teamMember = model({ team: t.belongsTo("team", { inverse: "members", onDelete: "cascade" }), user: t.belongsTo("user", { inverse: "memberships" }) }, { load: "eager" });
const project = model({ team: t.belongsTo("team", { inverse: "projects", onDelete: "cascade" }), title: t.string() }, { load: "eager" });
const schema = createSchema({ user, team, teamMember, project });

/** One named rule over two access paths: the team's owner column, or a membership. */
const hasTeamAccess = defineRule(
  schema,
  "team",
  (row, $) => {
    return $.or(
      row.ownerId.is($.viewer.id),
      row.members.some((member) => {
        return member.userId.is($.viewer.id);
      }),
    );
  },
  { name: "team.access" },
);

const permissions = definePermissions(schema, [
  defineModelRules(schema, "user", {
    read: (row, $) => {
      return row.id.is($.viewer.id);
    },
  }),
  defineModelRules(schema, "team", {
    read: (row) => {
      return hasTeamAccess(row);
    },
  }),
  defineModelRules(schema, "teamMember", {
    read: (row, $) => {
      return $.canRead(row.team);
    },
  }),
  defineModelRules(schema, "project", {
    read: (row) => {
      return hasTeamAccess(row.team);
    },
  }),
]);

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

describePg("a named rule over two access paths", () => {
  it("gives owners and members the rows, and follows changes to either path", async () => {
    const env = await freshEngine(schema, permissions);
    cleanups.push(env.close);
    const ids = { olga: generateId(), max: generateId(), ada: generateId(), studio: generateId(), maxInStudio: generateId(), roadmap: generateId() };
    await env.engine.systemWrite([
      { type: "create", model: "user", id: ids.olga, data: { id: ids.olga, name: "Olga" } },
      { type: "create", model: "user", id: ids.max, data: { id: ids.max, name: "Max" } },
      { type: "create", model: "user", id: ids.ada, data: { id: ids.ada, name: "Ada" } },
      { type: "create", model: "team", id: ids.studio, data: { id: ids.studio, ownerId: ids.olga, name: "Studio" } },
      { type: "create", model: "teamMember", id: ids.maxInStudio, data: { id: ids.maxInStudio, teamId: ids.studio, userId: ids.max } },
      { type: "create", model: "project", id: ids.roadmap, data: { id: ids.roadmap, teamId: ids.studio, title: "Roadmap" } },
    ]);
    expect([...env.engine.compiled.kinds.keys()].filter((kind) => kind.startsWith("team.access")).sort()).toEqual(["team.access#1", "team.access#2"]);
    const olga = await connectClient(env.engine, { viewer: ids.olga });
    const max = await connectClient(env.engine, { viewer: ids.max });
    const ada = await connectClient(env.engine, { viewer: ids.ada });
    cleanups.push(async () => {
      for (const client of [olga, max, ada]) client.disconnect();
    });
    const sees = (client: typeof olga) => {
      return [client.db.team.get(ids.studio)?.name ?? null, client.db.project.get(ids.roadmap)?.title ?? null];
    };
    expect(sees(olga)).toEqual(["Studio", "Roadmap"]);
    expect(sees(max)).toEqual(["Studio", "Roadmap"]);
    expect(sees(ada)).toEqual([null, null]);

    // Ownership moves to Ada, and Max leaves the team.
    await env.engine.systemWrite([{ type: "update", model: "team", id: ids.studio, data: { ownerId: ids.ada } }]);
    await env.engine.systemWrite([{ type: "delete", model: "teamMember", id: ids.maxInStudio }]);
    await env.engine.idle();
    await olga.connection.settled();
    await max.connection.settled();
    await ada.connection.settled();
    expect(sees(olga)).toEqual([null, null]);
    expect(sees(max)).toEqual([null, null]);
    expect(sees(ada)).toEqual(["Studio", "Roadmap"]);
  });
});
