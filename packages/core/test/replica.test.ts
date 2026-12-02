import { describe, expect, it } from "vitest";
import { issuesSchema } from "@clientdb/fixtures";
import { completeRow, completeUpdate, CoreError, Replica, toRowArray } from "@clientdb/core";
import { model, schema, t } from "@clientdb/schema";

const env = { now: () => 1234, newId: () => "generated" };
const issue = (id: string, extra: Record<string, unknown> = {}) => ({ id, teamId: "t1", title: id, hidden: false, assigneeId: null, updatedAt: 1, archivedAt: null, archivedBy: null, ...extra });

describe("Replica", () => {
  it("completes inserts with portable defaults and derived values", () => {
    const row = completeRow(issuesSchema.meta.issue, { teamId: "t1", title: "x" }, env);
    expect(row).toEqual({ id: "generated", teamId: "t1", title: "x", hidden: false, assigneeId: null, updatedAt: 1234, archivedAt: null, archivedBy: null });
    expect(() => completeRow(issuesSchema.meta.issue, { teamId: "t1" }, env)).toThrow(/title/);
    expect(() => completeRow(issuesSchema.meta.issue, { teamId: "t1", title: "x", nope: 1 }, env)).toThrow(CoreError);
  });

  it("stamps updatedAt fields on updates that change something, unless the update sets them", () => {
    const note = model("note", { id: t.id(), title: t.string(), editedAt: t.timestamp().updatedAt() });
    const meta = schema({ note }).meta.note;
    expect(meta.updatedAtFields).toEqual(["editedAt"]);
    const current = { id: "n1", title: "a", editedAt: 1 };
    expect(completeUpdate(meta, { title: "b" }, current, env)).toEqual({ title: "b", editedAt: 1234 });
    expect(completeUpdate(meta, { title: "a" }, current, env)).toEqual({ title: "a" });
    expect(completeUpdate(meta, { title: "b", editedAt: 5 }, current, env)).toEqual({ title: "b", editedAt: 5 });
    expect(completeRow(meta, { title: "x" }, env)).toEqual({ id: "generated", title: "x", editedAt: 1234 });
    expect(() => model("old", { id: t.id(), at: t.timestamp() }, { updatedAt: ["at"] } as never)).toThrow(/field modifier/);
  });

  it("reports row changes once per change set with the state before it", () => {
    const r = new Replica(issuesSchema, { clientId: "c" });
    r.ingest("issue", [toRowArray(issuesSchema.meta.issue, issue("i1"))]);
    expect(r.take().resets).toEqual(["issue"]);
    r.commit("tx1", [{ type: "update", model: "issue", id: "i1", data: { title: "a" } }]);
    r.commit("tx2", [{ type: "update", model: "issue", id: "i1", data: { title: "b" } }]);
    const changes = r.take();
    expect(changes.rows).toHaveLength(1);
    expect(changes.rows[0]!.prevData[2]).toBe("i1");
    expect(changes.rows[0]!.row.data[2]).toBe("b");
    expect(r.outbox().map((t) => t.clientTransactionId)).toEqual(["tx1", "tx2"]);
  });

  it("keeps row objects stable while a row is known", () => {
    const r = new Replica(issuesSchema, { clientId: "c" });
    r.ingest("issue", [toRowArray(issuesSchema.meta.issue, issue("i1"))]);
    const row = r.get("issue", "i1")!;
    r.commit("tx1", [{ type: "update", model: "issue", id: "i1", data: { title: "a" } }]);
    expect(r.get("issue", "i1")).toBe(row);
    r.commit("tx2", [{ type: "delete", model: "issue", id: "i1" }]);
    expect(r.get("issue", "i1")).toBeUndefined();
    expect(row.visible).toBe(false);
  });

  it("aborts an open transaction without a trace", () => {
    const r = new Replica(issuesSchema, { clientId: "c" });
    r.ingest("issue", [toRowArray(issuesSchema.meta.issue, issue("i1"))]);
    r.take();
    r.begin("tx1");
    r.apply({ type: "update", model: "issue", id: "i1", data: { title: "a" } });
    r.setDraft("issue", "i1", { hidden: true });
    r.abort();
    expect(r.get("issue", "i1")!.data.slice(2, 4)).toEqual(["i1", false]);
    expect(r.outbox()).toEqual([]);
    expect(r.canUndo).toBe(false);
  });
});
