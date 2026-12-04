import { describe, expect, it } from "vitest";
import { accessPlan, Replica, toRowArray, type LoadResult, type WireRow } from "@clientdb/core";
import { createSchema, model, t } from "@clientdb/schema";

const team = model({ name: t.string() }, { load: "eager" });
const license = model({ team: t.belongsTo("team", { inverse: "licenses" }), key: t.string() });
const schema = createSchema({ team, license });
const plan = accessPlan({
  team: { read: [{ atoms: [{ type: "id", kind: "team" }] }], fields: {} },
  license: { read: [{ atoms: [{ type: "fkToken", kind: "team", column: "teamId" }] }], fields: {} },
});

const licenseRow = (id: string, teamId: string, key: string) => {
  return toRowArray(schema.meta.license, { id, teamId, key });
};
const wire = (row: unknown[], stamp: number): WireRow => {
  return [...row, stamp];
};
const upsert = (id: string, teamId: string, key: string, stamp: number) => {
  return { type: "upsert" as const, model: "license", id, stamp, row: licenseRow(id, teamId, key) };
};
const byTeam = (teamId: string) => {
  return { model: "license", field: "teamId", key: teamId };
};
/** The viewer's tokens, as every answer names them (the last replica's from `withTokens`). */
let viewerTokens: string[] = [];
const loaded = (actions: LoadResult["actions"], covered: LoadResult["covered"], stamp: number, tokens: string[] = viewerTokens): LoadResult => {
  return { actions, covered, stamp, tokens, planHash: plan.hash };
};
const withTokens = (tokens: string[]) => {
  viewerTokens = tokens;
  const replica = new Replica(schema, { clientId: "c" });
  replica.setAccess({ tokens, planHash: plan.hash, plan });
  return replica;
};

describe("tombstones", () => {
  it("keep an older answer from bringing back a row the server removed", () => {
    const replica = withTokens(["team|t1"]);
    replica.receive({ syncId: "10", actions: [{ type: "delete", model: "license", id: "l1", stamp: 6 }] });
    replica.finishLoad(loaded([upsert("l1", "t1", "old", 5)], [byTeam("t1")], 5));
    expect(replica.get("license", "l1")).toBeUndefined();
    expect(replica.take().persist?.rows.some((row) => row.id === "l1" && row.row !== null)).toBe(false);
  });

  it("let the row back in with a copy read at or after the removal", () => {
    const replica = withTokens(["team|t2"]);
    replica.receive({ syncId: "10", actions: [{ type: "delete", model: "license", id: "l1", stamp: 6 }] });
    replica.finishLoad(loaded([upsert("l1", "t2", "moved", 6)], [byTeam("t2")], 6));
    expect(replica.get("license", "l1")?.data).toEqual(licenseRow("l1", "t2", "moved"));
  });
});

describe("load answers", () => {
  it("drop held rows of a key they complete that they no longer return", () => {
    const replica = withTokens(["team|t1"]);
    replica.finishLoad(loaded([upsert("l1", "t1", "a", 1), upsert("l2", "t1", "b", 1)], [byTeam("t1")], 1));
    replica.take();
    replica.finishLoad(loaded([upsert("l1", "t1", "a", 1)], [byTeam("t1")], 2));
    expect(replica.get("license", "l2")).toBeUndefined();
    expect(replica.take().persist?.rows.find((row) => row.id === "l2")).toEqual({ model: "license", id: "l2", row: null, stamp: 1 });
  });

  it("keep rows the server sent after the answer was read", () => {
    const replica = withTokens(["team|t1"]);
    replica.markCovered("license", "teamId", "t1");
    replica.receive({ syncId: "4", actions: [upsert("l3", "t1", "new", 4)] });
    replica.finishLoad(loaded([upsert("l1", "t1", "a", 1)], [byTeam("t1")], 3));
    expect(replica.get("license", "l3")?.data).toEqual(licenseRow("l3", "t1", "new"));
  });

  it("leave keys they don't complete alone", () => {
    const replica = withTokens(["team|t1", "team|t2"]);
    replica.finishLoad(loaded([upsert("l1", "t1", "a", 1), upsert("l2", "t2", "b", 1)], [byTeam("t1"), byTeam("t2")], 1));
    replica.finishLoad(loaded([], [byTeam("t1")], 2));
    expect(replica.get("license", "l1")).toBeUndefined();
    expect(replica.get("license", "l2")?.data).toEqual(licenseRow("l2", "t2", "b"));
  });

  it("are asked again when read before the viewer's tokens last changed", () => {
    const replica = withTokens(["team|t1"]);
    replica.receive({ syncId: "1", actions: [] });
    replica.receive({ syncId: "3", actions: [{ type: "tokens", add: [], remove: ["team|t1"] }] });
    expect(replica.finishLoad(loaded([upsert("l1", "t1", "a", 2)], [byTeam("t1")], 2)).retry).toBe(true);
    expect(replica.get("license", "l1")).toBeUndefined();
  });

  it("whose rows the viewer can no longer read are dropped by evaluation", () => {
    const replica = withTokens(["team|t1"]);
    replica.receive({ syncId: "1", actions: [] });
    replica.finishLoad(loaded([upsert("l1", "t1", "a", 1), upsert("l2", "t2", "b", 1)], [], 1));
    expect(replica.get("license", "l1")?.data).toEqual(licenseRow("l1", "t1", "a"));
    expect(replica.get("license", "l2")).toBeUndefined();
  });
});

describe("reloads", () => {
  it("take the server's rows whatever their stamps, forget removals, and drop rows not returned", () => {
    const replica = new Replica(schema, { clientId: "c" });
    replica.ingest("team", [wire(toRowArray(schema.meta.team, { id: "t1", name: "after the backup" }), 900), wire(["t3", "gone after the restore"], 1)]);
    replica.receive({ syncId: "900", actions: [{ type: "delete", model: "team", id: "t2", stamp: 800 }] });
    const generation = replica.startReload("team");
    replica.ingest("team", [wire(toRowArray(schema.meta.team, { id: "t1", name: "restored" }), 500), wire(toRowArray(schema.meta.team, { id: "t2", name: "restored too" }), 400)]);
    replica.ingest("team", [wire(toRowArray(schema.meta.team, { id: "t1", name: "older copy in the same reload" }), 450)]);
    replica.finishReload("team", generation);
    expect(replica.get("team", "t1")?.data).toEqual(["t1", "restored"]);
    expect(replica.get("team", "t2")?.data).toEqual(["t2", "restored too"]);
    expect(replica.get("team", "t3")).toBeUndefined();
    replica.receive({ syncId: "901", actions: [{ type: "upsert", model: "team", id: "t1", stamp: 600, row: ["t1", "edited after the restore"] }] });
    expect(replica.get("team", "t1")?.data).toEqual(["t1", "edited after the restore"]);
  });

  it("ingest outside a reload ignores older stamps", () => {
    const replica = new Replica(schema, { clientId: "c" });
    replica.ingest("team", [wire(["t1", "new"], 900)]);
    replica.ingest("team", [wire(["t1", "old"], 500)]);
    expect(replica.get("team", "t1")?.data).toEqual(["t1", "new"]);
  });
});

describe("access loss", () => {
  it("rejects unsent transactions on dropped rows, and leaves sent ones to the server", () => {
    const replica = withTokens(["team|t1", "team|t2"]);
    replica.ingest("team", [wire(["t1", "one"], 1), wire(["t2", "two"], 1)]);
    replica.receive({ syncId: "1", actions: [] });
    replica.commit("sent", [{ type: "update", model: "team", id: "t1", data: { name: "sent edit" } }, { type: "update", model: "team", id: "t2", data: { name: "kept" } }]);
    replica.stampBases();
    replica.commit("unsent", [{ type: "update", model: "team", id: "t1", data: { name: "unsent edit" } }]);
    replica.take();
    replica.receive({ syncId: "2", actions: [{ type: "tokens", add: [], remove: ["team|t1"] }] });
    expect(replica.take().settled).toEqual([{ transactionId: "unsent", rejection: { clientTransactionId: "unsent", code: "AccessLost", message: "Lost access to team t1" } }]);
    expect(replica.outbox().map((transaction) => transaction.clientTransactionId)).toEqual(["sent"]);
    expect(replica.get("team", "t2")?.data).toEqual(["t2", "kept"]);
  });
});
