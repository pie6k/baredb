import { afterEach, expect, it } from "vitest";
import { issuesSchema, type IssuesSchema } from "@clientdb/fixtures";
import { generateId } from "@clientdb/schema";
import { connectClient, definePermissions, type RowRef, type SyncEngine } from "@clientdb/server";
import { describePg, freshEngine } from "./pg";

const permissions = definePermissions(issuesSchema, { viewer: "user" }, ({ viewer, and, or, not, named }) => {
  const memberOf = (t: RowRef<IssuesSchema, "team">) => named("team.member", t.members.some((m) => m.userId.is(viewer.id)));
  const adminOf = (t: RowRef<IssuesSchema, "team">) => named("team.admin", t.members.some((m) => and(m.userId.is(viewer.id), m.role.is("admin"))));
  return {
    user: { read: (u) => or(u.id.is(viewer.id), u.memberships.some((m) => memberOf(m.team))) },
    team: { read: (t) => memberOf(t) },
    teamMember: {
      read: (m) => memberOf(m.team),
      create: { when: (m) => adminOf(m.team) },
      update: { when: (m) => adminOf(m.team), fields: ["role"] },
      delete: { when: (m) => or(adminOf(m.team), m.userId.is(viewer.id)) },
    },
    issue: {
      read: (i) => or(and(not(i.hidden), memberOf(i.team)), and(i.hidden, adminOf(i.team))),
      create: { when: (i) => memberOf(i.team) },
      update: { when: (i) => memberOf(i.team), fields: { title: true, assigneeId: true, updatedAt: true, teamId: true, hidden: (i) => adminOf(i.team) } },
      archive: { when: (i) => memberOf(i.team) },
      delete: { when: (i) => memberOf(i.team) },
    },
    comment: { read: (c) => c.issue.canRead(), create: { when: (c) => c.issue.canRead() }, delete: { when: (c) => c.issue.canRead() } },
  };
});

const tenant = "acme";
const ids = { alice: generateId(), bob: generateId(), teamT: generateId(), teamU: generateId(), i1: generateId(), i2: generateId(), mAlice: generateId(), mBob: generateId() };

async function seed(engine: SyncEngine) {
  await engine.systemWrite(tenant, [
    { op: "create", model: "user", id: ids.alice, data: { id: ids.alice, name: "Alice" } },
    { op: "create", model: "user", id: ids.bob, data: { id: ids.bob, name: "Bob" } },
    { op: "create", model: "team", id: ids.teamT, data: { id: ids.teamT, name: "T" } },
    { op: "create", model: "team", id: ids.teamU, data: { id: ids.teamU, name: "U" } },
    { op: "create", model: "teamMember", id: ids.mAlice, data: { id: ids.mAlice, userId: ids.alice, teamId: ids.teamT, role: "admin" } },
    { op: "create", model: "teamMember", id: ids.mBob, data: { id: ids.mBob, userId: ids.bob, teamId: ids.teamT, role: "member" } },
    { op: "create", model: "teamMember", id: generateId(), data: { userId: ids.alice, teamId: ids.teamU, role: "admin", id: generateId() } },
    { op: "create", model: "issue", id: ids.i1, data: { id: ids.i1, teamId: ids.teamT, title: "Visible", hidden: false, assigneeId: null, updatedAt: 1, archivedAt: null, archivedBy: null } },
    { op: "create", model: "issue", id: ids.i2, data: { id: ids.i2, teamId: ids.teamT, title: "Hidden", hidden: true, assigneeId: null, updatedAt: 2, archivedAt: null, archivedBy: null } },
  ]);
}

describePg("engine: users / teams / hidden issues (design doc §3.5)", () => {
  let close: (() => Promise<void>) | null = null;
  afterEach(async () => {
    await close?.();
    close = null;
  });

  async function boot() {
    const env = await freshEngine(issuesSchema, permissions);
    close = env.close;
    await seed(env.engine);
    await env.engine.idle();
    const alice = await connectClient(env.engine, { schema: issuesSchema, tenantId: tenant, viewerId: ids.alice });
    const bob = await connectClient(env.engine, { schema: issuesSchema, tenantId: tenant, viewerId: ids.bob });
    return { engine: env.engine, alice, bob };
  }

  it("bootstraps only what each viewer may see", async () => {
    const { alice, bob } = await boot();
    expect(alice.db.issue.all.map((i) => i.title).sort()).toEqual(["Hidden", "Visible"]);
    expect(bob.db.issue.all.map((i) => i.title)).toEqual(["Visible"]);
    expect(bob.db.team.all.map((t) => t.name)).toEqual(["T"]);
    expect([...bob.db.groups].sort()).toEqual([`team.member|${ids.teamT}`, `user|${ids.bob}`]);
  });

  it("promotion delivers hidden issues; demotion evicts them and rejects pending edits", async () => {
    const { engine, alice, bob } = await boot();
    await alice.db.teamMember.get(ids.mBob)!.update({ role: "admin" }).confirmed;
    await engine.idle();
    expect(bob.db.issue.all.map((i) => i.title).sort()).toEqual(["Hidden", "Visible"]);
    expect(bob.db.groups.has(`team.admin|${ids.teamT}`)).toBe(true);

    // Bob edits the hidden issue while Alice demotes him.
    const edit = bob.db.issue.get(ids.i2)!;
    edit.title = "Bob's edit";
    await alice.db.teamMember.get(ids.mBob)!.update({ role: "member" }).confirmed;
    await engine.idle();
    expect(bob.db.issue.get(ids.i2)).toBeUndefined();
    expect(bob.db.issue.all.map((i) => i.title)).toEqual(["Visible"]);
  });

  it("hiding and unhiding moves an issue out of and back into a member's view", async () => {
    const { engine, alice, bob } = await boot();
    await alice.db.issue.get(ids.i1)!.update({ hidden: true }).confirmed;
    await engine.idle();
    expect(bob.db.issue.get(ids.i1)).toBeUndefined();
    expect(alice.db.issue.get(ids.i1)!.hidden).toBe(true);
    await alice.db.issue.get(ids.i1)!.update({ hidden: false }).confirmed;
    await engine.idle();
    expect(bob.db.issue.get(ids.i1)?.title).toBe("Visible");
  });

  it("moving an issue to another team moves it out of non-members' view", async () => {
    const { engine, alice, bob } = await boot();
    await alice.db.issue.get(ids.i1)!.update({ teamId: ids.teamU }).confirmed;
    await engine.idle();
    expect(bob.db.issue.get(ids.i1)).toBeUndefined();
    expect(alice.db.issue.get(ids.i1)!.team.name).toBe("U");
  });

  it("refuses writes the rules forbid (field-level rule)", async () => {
    const { engine, alice, bob } = await boot();
    const handle = bob.db.issue.get(ids.i1)!.update({ hidden: true });
    await expect(handle.confirmed).rejects.toMatchObject({ rejection: { code: "Forbidden" } });
    expect(bob.db.issue.get(ids.i1)!.hidden).toBe(false);
    await engine.idle();
    expect(alice.db.issue.get(ids.i1)!.hidden).toBe(false);
  });

  it("catches up after being removed and re-added while offline", async () => {
    const { engine, alice, bob } = await boot();
    bob.disconnect();
    await alice.db.issue.get(ids.i1)!.update({ title: "Renamed while Bob was away" }).confirmed;
    await alice.db.teamMember.get(ids.mBob)!.delete().handle.confirmed;
    const newIssue = alice.db.issue.create({ teamId: ids.teamT, title: "Created while away" });
    await engine.idle();
    await bob.reconnect();
    await engine.idle();
    expect(bob.db.issue.count).toBe(0);
    expect(bob.db.team.count).toBe(0);

    await alice.db.tx(() => void alice.db.teamMember.create({ userId: ids.bob, teamId: ids.teamT, role: "member" })).confirmed;
    await engine.idle();
    expect(bob.db.issue.all.map((i) => i.title).sort()).toEqual(["Created while away", "Renamed while Bob was away"]);
    expect(bob.db.issue.get(newIssue.id)).toBeDefined();
  });

  it("loads partial models on demand and keeps them live", async () => {
    const { engine, alice, bob } = await boot();
    alice.db.comment.create({ issueId: ids.i1, body: "first" });
    await engine.idle();
    const issue = bob.db.issue.get(ids.i1)!;
    await issue.comments.load();
    expect(issue.comments.status).toBe("complete");
    expect(issue.comments.all.map((c) => c.body)).toEqual(["first"]);
    alice.db.comment.create({ issueId: ids.i1, body: "second" });
    await engine.idle();
    expect(issue.comments.count).toBe(2);
  });

  it("hard delete cascades on every client and undo restores the subtree with original ids", async () => {
    const { engine, alice, bob } = await boot();
    const issue = alice.db.issue.get(ids.i1)!;
    await issue.comments.load();
    const comment = alice.db.comment.create({ issueId: ids.i1, body: "keep me" });
    await engine.idle();
    await bob.db.issue.get(ids.i1)!.comments.load();
    const result = issue.delete();
    expect(result.undoable).toBe(true);
    await result.handle.confirmed;
    await engine.idle();
    expect(bob.db.issue.get(ids.i1)).toBeUndefined();
    expect(bob.db.comment.includeArchived().count).toBe(0);

    await alice.db.undo()!.handle.confirmed;
    await engine.idle();
    expect(bob.db.issue.get(ids.i1)?.title).toBe("Visible");
    expect(bob.db.comment.includeArchived().all.map((c) => c.id)).toEqual([comment.id]);
  });
});
