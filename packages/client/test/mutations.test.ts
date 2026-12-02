import { toRowArray } from "@clientdb/core";
import { describe, expect, it } from "vitest";
import { createDatabaseClient, TransactionError } from "@clientdb/client";
import { issuesSchema } from "@clientdb/fixtures";
import { ids, setup, tick } from "./helpers";

const issueRow = (data: Record<string, unknown>) => toRowArray(issuesSchema.meta.issue, data);

describe("mutation API", () => {
  it("assignment marks dirty without sending; save sends; revert discards", async () => {
    const { db, seeded, server } = setup();
    const issue = db.issue.get(seeded.issueRows[0]!.id)!;
    issue.title = "Draft";
    expect(issue.title).toBe("Draft");
    expect(issue.isDirty).toBe(true);
    expect(issue.dirtyFields).toEqual(["title"]);
    await tick();
    expect(server.received).toHaveLength(0);
    issue.revert();
    expect(issue.title).toBe("Issue 0");
    expect(issue.isDirty).toBe(false);

    issue.set({ title: "Saved", hidden: true });
    const handle = issue.save()!;
    expect(issue.isDirty).toBe(false);
    await handle.confirmed;
    expect(handle.status).toBe("confirmed");
    expect(server.received[0]!.operations).toEqual([{ type: "update", model: "issue", id: issue.id, data: { title: "Saved", hidden: true } }]);
    expect(server.rows.issue!.get(issue.id)!.title).toBe("Saved");
    expect(issue.save()).toBeNull();
  });

  it("update() is set + save in one transaction", async () => {
    const { db, seeded, server } = setup();
    const issue = db.issue.get(seeded.issueRows[0]!.id)!;
    await issue.update({ title: "Via update" }).confirmed;
    expect(server.rows.issue!.get(issue.id)!.title).toBe("Via update");
  });

  it("creates rows with defaults and generated ids", async () => {
    const { db, server } = setup();
    const issue = db.issue.create({ teamId: ids.teamA, title: "New" });
    expect(issue.hidden).toBe(false);
    expect(issue.assigneeId).toBeNull();
    expect(issue.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(db.team.get(ids.teamA)!.issues.count).toBe(4);
    expect(() => db.issue.create({ teamId: ids.teamA } as never)).toThrow(/title/);
    await tick();
    expect(server.rows.issue!.has(issue.id)).toBe(true);
  });

  it("db.$transaction is atomic, collects assignments and rolls back on throw", async () => {
    const { db, seeded, server } = setup();
    const [a, b] = seeded.issueRows.map((r) => db.issue.get(r.id)!);
    const handle = db.$transaction(() => {
      a!.title = "A2";
      b!.title = "B2";
      db.issue.create({ teamId: ids.teamB, title: "C" });
    });
    await handle.confirmed;
    expect(server.received).toHaveLength(1);
    expect(server.received[0]!.operations.map((o) => o.type)).toEqual(["create", "update", "update"]);

    expect(() =>
      db.$transaction(() => {
        a!.title = "Never";
        db.issue.create({ teamId: ids.teamB, title: "Never" });
        throw new Error("boom");
      }),
    ).toThrow("boom");
    expect(a!.title).toBe("A2");
    expect(db.issue.where({ title: "Never" }).count).toBe(0);
  });

  it("autoSave: microtask saves assignments without explicit save()", async () => {
    const { db, seeded, server } = setup({ client: { autoSave: "microtask" } });
    db.issue.get(seeded.issueRows[0]!.id)!.title = "Auto";
    await tick();
    await tick();
    expect(server.rows.issue!.get(seeded.issueRows[0]!.id)!.title).toBe("Auto");
  });

  it("read-only clients refuse writes", () => {
    const { server, seeded } = setup();
    const db = createDatabaseClient({ schema: issuesSchema, network: false });
    db.$view.setSession({ viewer: null, claims: [], readOnly: true });
    db.$ingest("issue", server.snapshot("issue"));
    const issue = db.issue.get(seeded.issueRows[0]!.id)!;
    expect(() => (issue.title = "x")).toThrow(/read-only/);
    expect(() => db.issue.create({ teamId: ids.teamA, title: "x" })).toThrow(/read-only/);
  });
});

describe("sync with a server", () => {
  it("rebases pending local changes onto incoming server changes", async () => {
    const { db, seeded, server } = setup({ loopback: { mode: "manual" } });
    const issue = db.issue.get(seeded.issueRows[0]!.id)!;
    issue.update({ title: "Local" });
    await tick();
    // Another user changes a different field and, later, the same field.
    server.serverWrite({ type: "update", model: "issue", id: issue.id, data: { hidden: true } });
    server.deliver();
    expect(issue.title).toBe("Local");
    expect(issue.hidden).toBe(true);
    expect(db.$pendingCount).toBe(0);
    expect(server.rows.issue!.get(issue.id)!.title).toBe("Local");
  });

  it("keeps the pending value until confirmation, then shows server state", async () => {
    const { db, seeded, server } = setup({ loopback: { mode: "manual" } });
    const issue = db.issue.get(seeded.issueRows[0]!.id)!;
    server.serverWrite({ type: "update", model: "issue", id: issue.id, data: { title: "Theirs" } });
    issue.update({ title: "Mine" });
    await tick();
    // The other write was applied first on the server, ours second: ours wins after confirmation.
    server.deliver();
    expect(issue.title).toBe("Mine");
    expect(db.$pendingCount).toBe(0);
  });

  it("rolls back rejected transactions and reports them", async () => {
    const errors: string[] = [];
    const { db, seeded } = setup({
      loopback: { validate: (tx) => (tx.operations.some((o) => o.type === "update" && o.data.title === "forbidden") ? { code: "Forbidden", message: "no" } : null) },
      client: { onTransactionError: (r) => errors.push(r.code) },
    });
    const issue = db.issue.get(seeded.issueRows[0]!.id)!;
    const handle = issue.update({ title: "forbidden" });
    expect(issue.title).toBe("forbidden");
    await expect(handle.confirmed).rejects.toBeInstanceOf(TransactionError);
    expect(issue.title).toBe("Issue 0");
    expect(handle.status).toBe("rejected");
    expect(errors).toEqual(["Forbidden"]);
  });

  it("converges multiple clients", async () => {
    const { makeClient, db, seeded } = setup();
    const other = makeClient(ids.bob);
    db.issue.get(seeded.issueRows[0]!.id)!.update({ title: "From A" });
    const created = other.issue.create({ teamId: ids.teamB, title: "From B" });
    await tick();
    await tick();
    expect(other.issue.get(seeded.issueRows[0]!.id)!.title).toBe("From A");
    expect(db.issue.get(created.id)?.title).toBe("From B");
    expect(db.issue.count).toBe(other.issue.count);
  });

  it("ignores stale actions by revision", () => {
    const { db, seeded } = setup();
    const id = seeded.issueRows[0]!.id;
    db.$receive({ syncId: "1", actions: [{ type: "upsert", model: "issue", id, revision: 100, row: issueRow({ ...seeded.issueRows[0]!, title: "new" }) }] });
    db.$receive({ syncId: "2", actions: [{ type: "upsert", model: "issue", id, revision: 50, row: issueRow({ ...seeded.issueRows[0]!, title: "old" }) }] });
    expect(db.issue.get(id)!.title).toBe("new");
  });
});
