import { readFileSync } from "node:fs";
import Ajv2020 from "ajv/dist/2020.js";
import { afterEach, expect, it } from "vitest";
import { canonicalRow, Digest, clientHeaders, PROTOCOL_VERSION, type SyncAction, type SyncPacket } from "@clientdb/core";
import { issuesSchema } from "@clientdb/fixtures";
import { generateId } from "@clientdb/schema";
import { createFetchHandler, createSession } from "@clientdb/server";
import { issuesPermissions } from "./issuesPermissions";
import { describePg, freshEngine } from "./pg";

const ajv = new Ajv2020({ strict: false, allErrors: true });
ajv.addSchema(JSON.parse(readFileSync(new URL("../../../spec/protocol.schema.json", import.meta.url), "utf8")), "protocol");
const check = (def: string, value: unknown) => {
  const ok = ajv.validate(`protocol#/$defs/${def}`, value);
  expect(ok, `${def}: ${ajv.errorsText()} in ${JSON.stringify(value).slice(0, 300)}`).toBe(true);
};

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0)) await c();
});

describePg("wire protocol v4 (spec/protocol.schema.json)", () => {
  it("everything the server emits matches the spec", async () => {
    const env = await freshEngine(issuesSchema, issuesPermissions);
    cleanups.push(env.close);
    const { engine } = env;
    const tenant = "proto";
    const ids = { alice: generateId(), bob: generateId(), team: generateId(), i1: generateId(), i2: generateId() };
    const issue = (id: string, extra: Record<string, unknown> = {}) => ({ id, teamId: ids.team, title: id, hidden: false, assigneeId: null, updatedAt: 1, archivedAt: null, archivedBy: null, ...extra });
    await engine.systemWrite([
      { type: "create", model: "user", id: ids.alice, data: { id: ids.alice, name: "Alice" } },
      { type: "create", model: "user", id: ids.bob, data: { id: ids.bob, name: "Bob" } },
      { type: "create", model: "team", id: ids.team, data: { id: ids.team, name: "T" } },
      { type: "create", model: "teamMember", id: "m1", data: { id: "m1", userId: ids.alice, teamId: ids.team, role: "admin" } },
      { type: "create", model: "teamMember", id: "m2", data: { id: "m2", userId: ids.bob, teamId: ids.team, role: "member" } },
      { type: "create", model: "issue", id: ids.i1, data: issue(ids.i1) },
      { type: "create", model: "comment", id: "c1", data: { id: "c1", issueId: ids.i1, body: "hi" } },
    ], { tenant });
    await engine.idle();

    const bobSession = createSession(ids.bob, { tenant });
    const boot: unknown[] = [];
    for await (const m of engine.bootstrap(bobSession)) boot.push(m);
    for (const m of boot) check("StreamMessage", m);
    expect(boot[0]).toMatchObject({ type: "meta", schema: issuesSchema.id, compatibility: "current" });
    const rows = boot.find((m) => (m as { type: string; model?: string }).type === "rows" && (m as { model: string }).model === "issue") as { rows: unknown[][] };
    // The row's values, then its stamp.
    expect(rows.rows[0]!.length).toBe(issuesSchema.meta.issue.fieldNames.length + 1);

    const partial = await engine.partial(bobSession, "comment", "issueId", ids.i1);
    check("LoadResult", partial);
    expect(partial.actions[0]).toMatchObject({ type: "upsert", row: ["c1", ids.i1, "hi"] });
    expect(partial.covered).toEqual([{ model: "comment", field: "issueId", key: ids.i1 }]);
    // A lazy model loads only by its load keys (and wholly without a field).
    expect(await engine.partial(bobSession, "comment", "body", "hi")).toMatchObject({ actions: [], covered: [] });
    // Whole, with the required parents the comment can't be read without.
    expect((await engine.partial(bobSession, "comment", null, undefined)).actions.map((action) => action.type === "upsert" && action.model)).toEqual(["comment", "issue", "team"]);

    const packets: SyncPacket[] = [];
    const bob = await engine.connect({ session: bobSession, clientId: "bob", send: (p) => packets.push(p) });
    const alice = await engine.connect({ session: createSession(ids.alice, { tenant }), clientId: "alice", send: () => {} });
    await bob.mutate([{ clientId: "bob", clientTransactionId: "t1", operations: [{ type: "create", model: "issue", id: ids.i2, data: issue(ids.i2) }] }]);
    await bob.mutate([{ clientId: "bob", clientTransactionId: "t2", operations: [{ type: "update", model: "issue", id: ids.i2, data: { hidden: true } }] }]);
    await engine.idle();
    await alice.mutate([{ clientId: "alice", clientTransactionId: "t2b", operations: [{ type: "update", model: "issue", id: ids.i2, data: { hidden: true } }] }]);
    await alice.mutate([{ clientId: "alice", clientTransactionId: "t3", operations: [{ type: "update", model: "teamMember", id: "m2", data: { role: "admin" } }] }]);
    await alice.mutate([{ clientId: "alice", clientTransactionId: "t4", operations: [{ type: "delete", model: "issue", id: ids.i1 }] }]);
    await engine.idle();
    await new Promise((r) => setTimeout(r, 50));
    for (const packet of packets) check("ServerMessage", { type: "packet", packet });
    const actions = packets.flatMap((p) => p.actions);
    expect(packets.some((p) => p.rejected?.some((r) => r.clientTransactionId === "t2" && r.code === "Forbidden"))).toBe(true);
    expect(actions.some((a) => a.type === "tokens" && a.add.length)).toBe(true);
    expect(actions.some((a) => a.type === "delete" && a.id === ids.i1)).toBe(true);

    const pulled: unknown[] = [];
    for await (const m of engine.pull({ session: bobSession, clientId: "bob2", since: "0", knownTokens: [] })) pulled.push(m);
    expect(pulled[0]).toMatchObject({ type: "meta", limits: { loads: 1000, forceSyncIds: 100 } });
    for (const m of pulled) check("StreamMessage", m);
    check("PullRequest", { sinceSyncId: "0", knownTokens: [], transactions: [{ clientId: "x", clientTransactionId: "y", operations: [{ type: "delete", model: "issue", id: "z" }], baseSyncId: "0" }] });
    const only: { type: string; model?: string }[] = [];
    for await (const m of engine.bootstrap(bobSession, { models: ["comment"] })) only.push(m as never);
    expect(only.filter((m) => m.type === "rows" || m.type === "done").every((m) => m.model === "comment")).toBe(true);

    const handler = createFetchHandler(engine, { session: () => ({ viewer: ids.bob, tenant }) });
    const old = await handler(new Request("http://x/sync/pull", { method: "POST", headers: { "content-type": "application/json", "clientdb-protocol": "2" }, body: JSON.stringify({ protocol: 2, clientId: "c", since: "0", knownGroups: [] }) }));
    expect(old.status).toBe(409);
    expect(await old.json()).toMatchObject({ type: "error", code: "ProtocolMismatch" });
    const schemaHeader = { ...clientHeaders({ schema: issuesSchema.id, clientId: "test-client" }) };
    const models = await handler(new Request("http://x/sync/bootstrap?models=team", { headers: schemaHeader }));
    const lines = (await models.text()).trim().split("\n").map((l) => JSON.parse(l) as { type: string; model?: string });
    expect(lines.filter((m) => m.model).every((m) => m.model === "team")).toBe(true);

    check("PullRequest", { sinceSyncId: "0", knownTokens: [], load: "all", interestHash: "2.a.b", interestChange: { baseHash: "1.c.d", add: ["issue:i1"], remove: [] }, replays: [{ id: "r1", addresses: ["issue:i1"], sinceStamp: 1, tokens: [] }], interest: ["issue:i1", "comment.issueId=i1"] });
    check("ClientMessage", { type: "hello", protocol: PROTOCOL_VERSION, schema: issuesSchema.id, clientId: "x", sinceSyncId: null, knownTokens: [], planHash: null, load: "lazy" });
    check("ServerMessage", { type: "hello", ...engine.serverState(bobSession, issuesSchema.manifest) });
    check("SchemaRegistration", { models: issuesSchema.manifest });
    const unknown = await handler(new Request("http://x/sync/bootstrap", { headers: clientHeaders({ schema: "0".repeat(32), clientId: "test-client" }) }));
    expect(unknown.status).toBe(412);
    check("ErrorMessage", await unknown.json());
    const revalidate = { items: [{ key: { model: "issue", field: null, key: null } }, { ids: { model: "comment", ids: ["c1", "gone"] } }] };
    check("RevalidateRequest", revalidate);
    const revalidated = await engine.revalidate(bobSession, revalidate);
    check("RevalidateResult", revalidated);
    const answer = revalidated.items[0]!;
    if (!("actions" in answer)) throw new Error("expected the issues");
    const digest = new Digest();
    for (const action of answer.actions as SyncAction[]) {
      if (action.type === "upsert" && action.model === "issue") digest.add(action.model, action.id, canonicalRow(issuesSchema.meta.issue.fieldNames, action.row, action.hidden));
    }
    const same = await engine.revalidate(bobSession, { ...revalidate, digests: { "0": digest.toString() } });
    check("RevalidateResult", same);
    expect(same.items[0]).toEqual({ same: true });
    // c1 went with its issue.
    expect(revalidated.items[1]).toEqual({ actions: [], removed: ["c1", "gone"] });
    const everything: unknown[] = [];
    for await (const m of engine.bootstrap(createSession(ids.bob, { tenant, load: "all" }), { load: "all" })) everything.push(m);
    for (const m of everything) check("StreamMessage", m);
    expect(everything.some((m) => (m as { model?: string }).model === "comment")).toBe(true);
    const refused = await handler(new Request("http://x/sync/bootstrap?load=all", { headers: schemaHeader }));
    expect(refused.status).toBe(403);
    check("ErrorMessage", await refused.json());
    const forceSync = { model: "issue", ids: [ids.i2] };
    check("ForceSyncRequest", forceSync);
    const repaired = await engine.forceSync(createSession(ids.bob, { tenant, forceSync: true }), forceSync);
    check("ForceSyncResult", repaired);
    expect(repaired.missing).toEqual([]);
    bob.close();
    alice.close();
  });
});
