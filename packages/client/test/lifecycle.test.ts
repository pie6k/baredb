import { accessPlan, toRowArray } from "@clientdb/core";
import { issuesSchema } from "@clientdb/fixtures";
import { describe, expect, it } from "vitest";
import { generateId } from "@clientdb/schema";
import { ids, setup, tick } from "./helpers";

const issueRow = (data: Record<string, unknown>) => toRowArray(issuesSchema.meta.issue, data);

function withComments(setupResult: ReturnType<typeof setup>, issueId: string, count: number) {
  const { db } = setupResult;
  const comments = Array.from({ length: count }, (_, i) => db.comment.create({ issueId, body: `c${i}` }));
  db.$markCovered("comment", "issueId", issueId);
  return comments;
}

describe("archive", () => {
  it("hides archived rows and their cascading descendants from default queries", async () => {
    const s = setup();
    const { db, seeded } = s;
    const issue = db.issue.get(seeded.issueRows[0]!.id)!;
    const [comment] = withComments(s, issue.id, 2);
    await tick();
    expect(issue.comments.count).toBe(2);
    await issue.archive().confirmed;
    expect(issue.isArchived).toBe(true);
    expect(issue.archivedBy).toBe(ids.alice);
    expect(comment!.isArchived).toBe(true);
    expect(db.team.get(ids.teamA)!.issues.count).toBe(2);
    expect(db.team.get(ids.teamA)!.issues.includeArchived().count).toBe(3);
    expect(db.issue.archived.all.map((i) => i.id)).toEqual([issue.id]);
    expect(db.comment.count).toBe(0);
    expect(db.comment.includeArchived().count).toBe(2);
    await issue.unarchive().confirmed;
    expect(db.comment.count).toBe(2);
  });

  it("undo of archive is unarchive", async () => {
    const { db, seeded, server } = setup();
    const issue = db.issue.get(seeded.issueRows[0]!.id)!;
    await issue.archive().confirmed;
    await db.$undo()!.handle.confirmed;
    expect(issue.isArchived).toBe(false);
    expect(server.rows.issue!.get(issue.id)!.archivedAt).toBeNull();
    await db.$redo()!.handle.confirmed;
    expect(issue.isArchived).toBe(true);
  });
});

describe("hard delete", () => {
  it('cascades along onDelete: "cascade" and nulls setNull references', async () => {
    const s = setup();
    const { db, seeded, server } = s;
    const issue = db.issue.get(seeded.issueRows[0]!.id)!;
    withComments(s, issue.id, 3);
    await tick();
    const alice = db.user.get(ids.alice)!;
    const assigned = alice.assignedIssues.first!;
    const result = alice.delete();
    expect(result.undoable).toBe(true);
    expect(alice.isDeleted).toBe(true);
    expect(assigned.assigneeId).toBeNull();
    await result.handle.confirmed;

    const del = issue.delete();
    expect(db.comment.count).toBe(0);
    await del.handle.confirmed;
    expect(server.rows.comment!.size).toBe(0);
    expect(issue.isDeleted).toBe(true);
  });

  it("refuses deletes restricted by references", () => {
    const { db } = setup();
    expect(() => db.team.get(ids.teamA)!.delete()).toThrow(/restrict/);
  });

  it("undo restores the row and its captured subtree with original ids (before send, in flight, confirmed)", async () => {
    for (const phase of ["unsent", "inflight", "confirmed"] as const) {
      const s = setup({ loopback: { mode: phase === "confirmed" ? "auto" : "manual" } });
      const { db, seeded, server } = s;
      const issue = db.issue.get(seeded.issueRows[1]!.id)!;
      const comments = withComments(s, issue.id, 2);
      if (phase === "confirmed") await tick();
      else {
        await tick();
        server.deliver();
      }
      const commentIds = comments.map((c) => c.id).sort();
      const result = issue.delete();
      expect(result.undoable).toBe(true);
      if (phase !== "unsent") await tick();
      if (phase === "confirmed") await result.handle.confirmed;
      const undone = db.$undo()!;
      expect(db.issue.get(issue.id)?.title).toBe("Issue 1");
      expect(db.issue.get(issue.id)!.comments.all.map((c) => c.id).sort()).toEqual(commentIds);
      await tick();
      if (phase !== "confirmed") server.deliver();
      await undone.handle.confirmed;
      expect(server.rows.issue!.has(issue.id)).toBe(true);
      expect([...server.rows.comment!.keys()].sort()).toEqual(commentIds);
      expect(db.issue.get(issue.id)!.comments.count).toBe(2);
    }
  });

  it("reports deletes with unloaded partial children as non-undoable", () => {
    const { db, seeded } = setup();
    const issue = db.issue.get(seeded.issueRows[2]!.id)!;
    expect(issue.comments.status).toBe("partial");
    const result = issue.delete();
    expect(result).toMatchObject({ undoable: false, unloadedDescendants: 1 });
    expect(db.$canUndo).toBe(false);
  });

  it("tombstones stop stale upserts from resurrecting deleted rows", () => {
    const { db, seeded } = setup();
    const id = seeded.issueRows[0]!.id;
    db.$receive({ syncId: "1", actions: [{ type: "delete", model: "issue", id, stamp: 10 }] });
    expect(db.issue.get(id)).toBeUndefined();
    db.$receive({ syncId: "2", actions: [{ type: "upsert", model: "issue", id, stamp: 5, row: issueRow(seeded.issueRows[0]!) }] });
    expect(db.issue.get(id)).toBeUndefined();
    db.$receive({ syncId: "3", actions: [{ type: "upsert", model: "issue", id, stamp: 11, row: issueRow(seeded.issueRows[0]!) }] });
    expect(db.issue.get(id)?.title).toBe("Issue 0");
  });
});

describe("undo / redo", () => {
  it("undoes updates, skipping fields changed by others since", async () => {
    const { db, seeded, server } = setup();
    const issue = db.issue.get(seeded.issueRows[0]!.id)!;
    await issue.update({ title: "Mine", hidden: true }).confirmed;
    server.serverWrite({ type: "update", model: "issue", id: issue.id, data: { hidden: false } });
    await tick();
    const result = db.$undo()!;
    expect(result.skipped).toEqual([{ model: "issue", id: issue.id, field: "hidden" }]);
    expect(issue.title).toBe("Issue 0");
    await result.handle.confirmed;
    expect(db.$canRedo).toBe(true);
    await db.$redo()!.handle.confirmed;
    expect(issue.title).toBe("Mine");
  });

  it("undoes creates and groups several transactions into one step", async () => {
    const { db } = setup();
    const created = db.issue.create({ teamId: ids.teamA, title: "temp" });
    db.$undo();
    expect(created.isDeleted).toBe(true);
    db.$undoGroup(() => {
      db.issue.create({ id: generateId(), teamId: ids.teamA, title: "g1" });
      db.issue.create({ teamId: ids.teamA, title: "g2" });
    });
    expect(db.issue.where({ teamId: ids.teamA }).count).toBe(5);
    db.$undo();
    expect(db.issue.where({ teamId: ids.teamA }).count).toBe(3);
    await tick();
  });

  it("a new change clears the redo stack; rejected transactions leave the undo stack", async () => {
    const { db, seeded } = setup({ loopback: { validate: (tx) => (tx.operations.some((o) => o.type === "update" && o.data.title === "bad") ? { code: "Forbidden", message: "no" } : null) } });
    const issue = db.issue.get(seeded.issueRows[0]!.id)!;
    await issue.update({ title: "one" }).confirmed;
    db.$undo();
    expect(db.$canRedo).toBe(true);
    issue.update({ title: "two" });
    expect(db.$canRedo).toBe(false);
    await tick();
    const bad = issue.update({ title: "bad" });
    await expect(bad.confirmed).rejects.toThrow();
    db.$undo();
    expect(issue.title).not.toBe("two");
  });
});

describe("access", () => {
  it("drops rows the viewer's tokens no longer read, rejects their unsent writes and leaves sent ones to the server", async () => {
    const { db, seeded, server } = setup({ loopback: { mode: "manual" } });
    const hidden = seeded.issueRows[0]!;
    const plan = accessPlan({
      issue: {
        read: [{ atoms: [{ type: "local", condition: { type: "eq", field: "hidden", value: false } }] }, { atoms: [{ type: "fkToken", kind: "team.admin", column: "teamId" }] }],
        fields: {},
      },
    });
    db.$view.setAccess({ tokens: [`team.admin|${hidden.teamId}`], planHash: plan.hash, plan });
    db.$receive({ syncId: "2", actions: [{ type: "upsert", model: "issue", id: hidden.id, stamp: 2, row: issueRow({ ...hidden, hidden: true }) }] });
    const issue = db.issue.get(hidden.id)!;
    issue.update({ title: "sent" });
    await tick();
    const unsent = issue.update({ title: "unsent" });
    db.$receive({ syncId: "3", actions: [{ type: "tokens", add: [], remove: [`team.admin|${hidden.teamId}`] }] });
    expect(db.issue.get(hidden.id)).toBeUndefined();
    await expect(unsent.confirmed).rejects.toMatchObject({ rejection: { code: "AccessLost" } });
    expect(db.$pendingCount).toBe(1);
    expect(db.issue.count).toBe(2);
    server.deliver();
  });
});
