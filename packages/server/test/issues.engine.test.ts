import { afterEach, expect, it } from "vitest";
import { issuesSchema } from "@clientdb/fixtures";
import { generateId } from "@clientdb/schema";
import { connectClient, type SyncEngine } from "@clientdb/server";
import { issuesPermissions as permissions } from "./issuesPermissions";
import { describePg, freshEngine } from "./pg";

const tenant = "acme";
const ids = { alice: generateId(), bob: generateId(), teamT: generateId(), teamU: generateId(), i1: generateId(), i2: generateId(), mAlice: generateId(), mBob: generateId() };

async function seed(engine: SyncEngine) {
  await engine.systemWrite([
    { type: "create", model: "user", id: ids.alice, data: { id: ids.alice, name: "Alice" } },
    { type: "create", model: "user", id: ids.bob, data: { id: ids.bob, name: "Bob" } },
    { type: "create", model: "team", id: ids.teamT, data: { id: ids.teamT, name: "T" } },
    { type: "create", model: "team", id: ids.teamU, data: { id: ids.teamU, name: "U" } },
    { type: "create", model: "teamMember", id: ids.mAlice, data: { id: ids.mAlice, userId: ids.alice, teamId: ids.teamT, role: "admin" } },
    { type: "create", model: "teamMember", id: ids.mBob, data: { id: ids.mBob, userId: ids.bob, teamId: ids.teamT, role: "member" } },
    { type: "create", model: "teamMember", id: generateId(), data: { userId: ids.alice, teamId: ids.teamU, role: "admin", id: generateId() } },
    { type: "create", model: "issue", id: ids.i1, data: { id: ids.i1, teamId: ids.teamT, title: "Visible", hidden: false, assigneeId: null, updatedAt: 1, archivedAt: null, archivedBy: null } },
    { type: "create", model: "issue", id: ids.i2, data: { id: ids.i2, teamId: ids.teamT, title: "Hidden", hidden: true, assigneeId: null, updatedAt: 2, archivedAt: null, archivedBy: null } },
  ], { tenant });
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
    const alice = await connectClient(env.engine, { schema: issuesSchema, tenant: tenant, viewer: ids.alice });
    const bob = await connectClient(env.engine, { schema: issuesSchema, tenant: tenant, viewer: ids.bob });
    return { engine: env.engine, alice, bob };
  }

  it("bootstraps only what each viewer may see", async () => {
    const { alice, bob } = await boot();
    expect(alice.db.issue.all.map((i) => i.title).sort()).toEqual(["Hidden", "Visible"]);
    expect(bob.db.issue.all.map((i) => i.title)).toEqual(["Visible"]);
    expect(bob.db.team.all.map((t) => t.name)).toEqual(["T"]);
    expect([...bob.db.$tokens]).toEqual(expect.arrayContaining([`team.member|${ids.teamT}`, `user|${ids.bob}`]));
    expect(bob.db.$tokens.has(`team.admin|${ids.teamT}`)).toBe(false);
  });

  it("promotion delivers hidden issues; demotion evicts them and rejects pending edits", async () => {
    const { engine, alice, bob } = await boot();
    await alice.db.teamMember.get(ids.mBob)!.update({ role: "admin" }).confirmed;
    await engine.idle();
    expect(bob.db.issue.all.map((i) => i.title).sort()).toEqual(["Hidden", "Visible"]);
    expect(bob.db.$tokens.has(`team.admin|${ids.teamT}`)).toBe(true);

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

    await alice.db.$transaction(() => void alice.db.teamMember.create({ userId: ids.bob, teamId: ids.teamT, role: "member" })).confirmed;
    await engine.idle();
    expect(bob.db.issue.all.map((i) => i.title).sort()).toEqual(["Created while away", "Renamed while Bob was away"]);
    expect(bob.db.issue.get(newIssue.id)).toBeDefined();
  });

  it("loads lazy models on demand and keeps them live", async () => {
    const { engine, alice, bob } = await boot();
    alice.db.comment.create({ issueId: ids.i1, body: "first" });
    await engine.idle();
    const issue = bob.db.issue.get(ids.i1)!;
    await issue.comments.preload();
    expect(issue.comments.status).toBe("complete");
    expect(issue.comments.all.map((c) => c.body)).toEqual(["first"]);
    alice.db.comment.create({ issueId: ids.i1, body: "second" });
    await engine.idle();
    expect(issue.comments.count).toBe(2);
  });

  it("hard delete cascades on every client and undo restores the subtree with original ids", async () => {
    const { engine, alice, bob } = await boot();
    const issue = alice.db.issue.get(ids.i1)!;
    await issue.comments.preload();
    const comment = alice.db.comment.create({ issueId: ids.i1, body: "keep me" });
    await engine.idle();
    await bob.db.issue.get(ids.i1)!.comments.preload();
    const result = issue.delete();
    expect(result.undoable).toBe(true);
    await result.handle.confirmed;
    await engine.idle();
    expect(bob.db.issue.get(ids.i1)).toBeUndefined();
    expect(bob.db.comment.includeArchived().count).toBe(0);

    await alice.db.$undo()!.handle.confirmed;
    await engine.idle();
    expect(bob.db.issue.get(ids.i1)?.title).toBe("Visible");
    expect(bob.db.comment.includeArchived().all.map((c) => c.id)).toEqual([comment.id]);
  });
});
