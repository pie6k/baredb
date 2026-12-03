import { describe, expect, it } from "vitest";
import { Replica, toRowArray, type WireRow } from "@clientdb/core";
import { createSchema, model, t } from "@clientdb/schema";

const team = model({ name: t.string() }, { load: "eager" });
const license = model({ team: t.belongsTo("team", { inverse: "licenses" }), key: t.string() });
const schema = createSchema({ team, license });

const licenseRow = (id: string, teamId: string, key: string) => {
  return toRowArray(schema.meta.license, { id, teamId, key });
};
const wire = (row: unknown[], revision: number, groups: string[]): WireRow => {
  return [...row, revision, groups] as WireRow;
};
const upsert = (id: string, teamId: string, key: string, revision: number) => {
  return { type: "upsert" as const, model: "license", id, revision, row: licenseRow(id, teamId, key), groups: [`team:${teamId}`] };
};
const byTeam = (teamId: string) => {
  return { model: "license", field: "teamId", key: teamId };
};

describe("moved deletes", () => {
  it("keep an older answer from bringing back a row that moved away while it was loading", () => {
    const replica = new Replica(schema, { clientId: "c" });
    const ticket = replica.beginLoad();
    replica.receive({ syncId: "10", actions: [{ type: "delete", model: "license", id: "l1", revision: 6, moved: true }] });
    replica.finishLoad(ticket, { actions: [upsert("l1", "t1", "old", 5)], covered: [byTeam("t1")] });
    expect(replica.get("license", "l1")).toBeUndefined();
    expect(replica.take().persist?.rows.some((row) => row.id === "l1" && row.row !== null)).toBe(false);
  });

  it("let the row back in at the revision it moved with, as a later grant delivers it", () => {
    const replica = new Replica(schema, { clientId: "c" });
    replica.receive({ syncId: "10", actions: [{ type: "delete", model: "license", id: "l1", revision: 6, moved: true }] });
    replica.ingest("license", [wire(licenseRow("l1", "t2", "moved"), 6, ["team:t2"])]);
    expect(replica.get("license", "l1")?.data).toEqual(licenseRow("l1", "t2", "moved"));
  });
});

describe("load answers", () => {
  it("drop held rows of a key they complete that they no longer hold", () => {
    const replica = new Replica(schema, { clientId: "c" });
    replica.receive({ syncId: "1", actions: [{ type: "groups", add: ["team:t1"], remove: [] }] });
    let ticket = replica.beginLoad();
    replica.finishLoad(ticket, { actions: [upsert("l1", "t1", "a", 1), upsert("l2", "t1", "b", 1)], covered: [byTeam("t1")] });
    replica.take();
    ticket = replica.beginLoad();
    replica.finishLoad(ticket, { actions: [upsert("l1", "t1", "a", 1)], covered: [byTeam("t1")] });
    expect(replica.get("license", "l2")).toBeUndefined();
    expect(replica.take().persist?.rows.find((row) => row.id === "l2")).toEqual({ model: "license", id: "l2", row: null, revision: 0, groups: ["team:t1"] });
  });

  it("keep rows the server sent after the load was asked", () => {
    const replica = new Replica(schema, { clientId: "c" });
    replica.receive({ syncId: "1", actions: [{ type: "groups", add: ["team:t1"], remove: [] }] });
    replica.markCovered("license", "teamId", "t1");
    const ticket = replica.beginLoad();
    replica.receive({ syncId: "2", actions: [upsert("l3", "t1", "new", 4)] });
    replica.finishLoad(ticket, { actions: [upsert("l1", "t1", "a", 1)], covered: [byTeam("t1")] });
    expect(replica.get("license", "l3")?.data).toEqual(licenseRow("l3", "t1", "new"));
  });

  it("leave keys they don't complete alone", () => {
    const replica = new Replica(schema, { clientId: "c" });
    let ticket = replica.beginLoad();
    replica.finishLoad(ticket, { actions: [upsert("l1", "t1", "a", 1), upsert("l2", "t2", "b", 1)], covered: [byTeam("t1"), byTeam("t2")] });
    ticket = replica.beginLoad();
    replica.finishLoad(ticket, { actions: [], covered: [byTeam("t1")] });
    expect(replica.get("license", "l1")).toBeUndefined();
    expect(replica.get("license", "l2")?.data).toEqual(licenseRow("l2", "t2", "b"));
  });

  it("don't bring back rows the server sent meanwhile through a group the viewer lost since", () => {
    const replica = new Replica(schema, { clientId: "c" });
    replica.receive({ syncId: "1", actions: [{ type: "groups", add: ["team:t1"], remove: [] }] });
    const ticket = replica.beginLoad();
    replica.receive({ syncId: "2", actions: [upsert("l1", "t1", "a", 1)] });
    replica.receive({ syncId: null, actions: [{ type: "groups", add: [], remove: ["team:t1"] }] });
    replica.finishLoad(ticket, { actions: [], covered: [byTeam("t1")] });
    expect(replica.get("license", "l1")).toBeUndefined();
  });

  it("apply rows the server sent meanwhile through groups the viewer still holds", () => {
    const replica = new Replica(schema, { clientId: "c" });
    replica.receive({ syncId: "1", actions: [{ type: "groups", add: ["team:t1", "team:t2"], remove: [] }] });
    const ticket = replica.beginLoad();
    replica.receive({ syncId: "2", actions: [upsert("l1", "t1", "a", 1)] });
    replica.receive({ syncId: null, actions: [{ type: "groups", add: [], remove: ["team:t2"] }] });
    replica.finishLoad(ticket, { actions: [], covered: [byTeam("t1")] });
    expect(replica.get("license", "l1")?.data).toEqual(licenseRow("l1", "t1", "a"));
  });
});

describe("reloads", () => {
  it("ask for held rows of a lazy model no coverage holds any more", () => {
    const replica = new Replica(schema, { clientId: "c" });
    replica.receive({ syncId: "1", actions: [{ type: "groups", add: ["team:t1"], remove: [] }] });
    const ticket = replica.beginLoad();
    replica.finishLoad(ticket, { actions: [upsert("l1", "t1", "a", 1)], covered: [byTeam("t1")] });
    replica.receive({ syncId: "2", actions: [{ type: "groups", add: ["team:t2"], remove: [] }] });
    expect(replica.coveredLoads("license")).toEqual([]);
    expect(replica.reloadLoads("license")).toEqual([{ model: "license", field: "id", key: "l1" }]);
    replica.markCovered("license", "teamId", "t1");
    expect(replica.reloadLoads("license")).toEqual([byTeam("t1")]);
  });

  it("replacing the server state takes the server's rows whatever their revisions, and forgets deletes", () => {
    const replica = new Replica(schema, { clientId: "c" });
    replica.ingest("team", [wire(toRowArray(schema.meta.team, { id: "t1", name: "after the backup" }), 900, ["g"])]);
    replica.receive({ syncId: "5", actions: [{ type: "delete", model: "team", id: "t2", revision: 800 }] });
    const generation = replica.startReload("team", { replace: true });
    replica.ingest("team", [wire(toRowArray(schema.meta.team, { id: "t1", name: "restored" }), 500, ["g"]), wire(toRowArray(schema.meta.team, { id: "t2", name: "restored too" }), 400, ["g"])]);
    replica.ingest("team", [wire(toRowArray(schema.meta.team, { id: "t1", name: "older copy in the same reload" }), 450, ["g"])]);
    replica.finishReload("team", generation);
    expect(replica.get("team", "t1")?.data).toEqual(["t1", "restored"]);
    expect(replica.get("team", "t2")?.data).toEqual(["t2", "restored too"]);
    replica.receive({ syncId: "6", actions: [{ type: "upsert", model: "team", id: "t1", revision: 600, row: ["t1", "edited after the restore"], groups: ["g"] }] });
    expect(replica.get("team", "t1")?.data).toEqual(["t1", "edited after the restore"]);
  });

  it("a normal reload still ignores older revisions", () => {
    const replica = new Replica(schema, { clientId: "c" });
    replica.ingest("team", [wire(["t1", "new"], 900, ["g"])]);
    const generation = replica.startReload("team");
    replica.ingest("team", [wire(["t1", "old"], 500, ["g"])]);
    replica.finishReload("team", generation);
    expect(replica.get("team", "t1")?.data).toEqual(["t1", "new"]);
  });
});

describe("eviction", () => {
  it("rejects unsent transactions on evicted rows, and leaves sent ones to the server", () => {
    const replica = new Replica(schema, { clientId: "c" });
    replica.receive({ syncId: "1", actions: [{ type: "groups", add: ["team:t1", "team:t2"], remove: [] }] });
    replica.ingest("team", [wire(["t1", "one"], 1, ["team:t1"]), wire(["t2", "two"], 1, ["team:t2"])]);
    replica.commit("sent", [{ type: "update", model: "team", id: "t1", data: { name: "sent edit" } }, { type: "update", model: "team", id: "t2", data: { name: "kept" } }]);
    replica.stampBases();
    replica.commit("unsent", [{ type: "update", model: "team", id: "t1", data: { name: "unsent edit" } }]);
    replica.take();
    replica.receive({ syncId: "2", actions: [{ type: "groups", add: [], remove: ["team:t1"] }] });
    expect(replica.take().settled).toEqual([{ transactionId: "unsent", rejection: { clientTransactionId: "unsent", code: "AccessLost", message: "Lost access to team t1" } }]);
    expect(replica.outbox().map((transaction) => transaction.clientTransactionId)).toEqual(["sent"]);
    expect(replica.get("team", "t2")?.data).toEqual(["t2", "kept"]);
  });
});
