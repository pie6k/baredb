import { afterEach, expect, it } from "vitest";
import { issuesSchema } from "@clientdb/fixtures";
import { generateId } from "@clientdb/schema";
import { connectClient, createSession, defineModelRules, definePermissions, defineRule, type SyncEngine } from "@clientdb/server";
import { describePg, freshEngine } from "./pg";

const isMember = defineRule(issuesSchema, "team", (team, $) => team.members.some((m) => m.userId.is($.viewer.id)), { name: "team.member" });
const isAdmin = defineRule(issuesSchema, "team", (team, $) => team.members.some((m) => $.and(m.userId.is($.viewer.id), m.role.is("admin"))), { name: "team.admin" });

/** Visible issues for members, hidden ones for admins; `either`: every issue for both, and every team for anyone. */
const permissions = (either: boolean) =>
  definePermissions(issuesSchema, [
    defineModelRules(issuesSchema, "user", { read: (u, $) => $.or(u.id.is($.viewer.id), u.memberships.some((m) => isMember(m.team))) }),
    // `either`: the team is readable before joining it, so no parent appears to bring the issues.
    defineModelRules(issuesSchema, "team", { read: (t, $) => (either ? $.authenticated : isMember(t)) }),
    defineModelRules(issuesSchema, "teamMember", { read: (m) => isMember(m.team) }),
    defineModelRules(issuesSchema, "issue", {
      read: (i, $) => (either ? $.anyOf({ member: isMember(i.team), admin: isAdmin(i.team) }) : $.anyOf({ visible: [$.not(i.hidden), isMember(i.team)], hidden: [i.hidden, isAdmin(i.team)] })),
    }),
    defineModelRules(issuesSchema, "comment", { read: (c, $) => $.canRead(c.issue) }),
  ]);

const tenant = "acme";
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

async function setup(either: boolean) {
  const env = await freshEngine(issuesSchema, permissions(either));
  cleanups.push(env.close);
  const ids = { alice: generateId(), bob: generateId(), team: generateId(), bobMembership: generateId(), visible: generateId(), hidden: generateId() };
  await env.engine.systemWrite(
    [
      { type: "create", model: "user", id: ids.alice, data: { id: ids.alice, name: "Alice" } },
      { type: "create", model: "user", id: ids.bob, data: { id: ids.bob, name: "Bob" } },
      { type: "create", model: "team", id: ids.team, data: { id: ids.team, name: "T" } },
      { type: "create", model: "teamMember", id: generateId(), data: { id: generateId(), userId: ids.alice, teamId: ids.team, role: "admin" } },
      { type: "create", model: "issue", id: ids.visible, data: { id: ids.visible, teamId: ids.team, title: "Visible", hidden: false, assigneeId: null, updatedAt: 1, archivedAt: null, archivedBy: null } },
      { type: "create", model: "issue", id: ids.hidden, data: { id: ids.hidden, teamId: ids.team, title: "Hidden", hidden: true, assigneeId: null, updatedAt: 2, archivedAt: null, archivedBy: null } },
    ],
    { tenant },
  );
  await env.engine.idle();
  return { engine: env.engine as SyncEngine, ids };
}

describePg("what a gained token grants", () => {
  it("a token item returns only what the client couldn't read without the token", async () => {
    const { engine, ids } = await setup(false);
    await engine.systemWrite([{ type: "create", model: "teamMember", id: ids.bobMembership, data: { id: ids.bobMembership, userId: ids.bob, teamId: ids.team, role: "admin" } }], { tenant });
    await engine.idle();
    const session = createSession(ids.bob, { tenant });
    const answer = await engine.revalidate(session, { items: [{ token: `team.admin|${ids.team}`, models: ["issue"] }] });
    const item = answer.items[0]!;
    expect("actions" in item && item.actions.filter((action) => action.type === "upsert" && action.model === "issue").map((action) => action.type === "upsert" && action.id)).toEqual([ids.hidden]);
  });

  it("rows either of two tokens gained together grants still arrive", async () => {
    const { engine, ids } = await setup(true);
    const bob = await connectClient(engine, { schema: issuesSchema, tenant, viewer: ids.bob });
    expect(bob.db.issue.count).toBe(0);
    // Joining as an admin grants team.member and team.admin at once; each grants every issue.
    await engine.systemWrite([{ type: "create", model: "teamMember", id: ids.bobMembership, data: { id: ids.bobMembership, userId: ids.bob, teamId: ids.team, role: "admin" } }], { tenant });
    await engine.idle();
    expect(bob.db.issue.all.map((issue) => issue.title).sort()).toEqual(["Hidden", "Visible"]);
    bob.disconnect();
  });

  it("promotion brings the hidden issues", async () => {
    const { engine, ids } = await setup(false);
    await engine.systemWrite([{ type: "create", model: "teamMember", id: ids.bobMembership, data: { id: ids.bobMembership, userId: ids.bob, teamId: ids.team, role: "member" } }], { tenant });
    await engine.idle();
    const bob = await connectClient(engine, { schema: issuesSchema, tenant, viewer: ids.bob });
    expect(bob.db.issue.all.map((issue) => issue.title)).toEqual(["Visible"]);
    await engine.systemWrite([{ type: "update", model: "teamMember", id: ids.bobMembership, data: { role: "admin" } }], { tenant });
    await engine.idle();
    expect(bob.db.issue.all.map((issue) => issue.title).sort()).toEqual(["Hidden", "Visible"]);
    bob.disconnect();
  });
});
