import { afterEach, expect, it } from "vitest";
import { canonicalRow, Digest, type SyncAction, type SyncPacket } from "@clientdb/core";
import { issuesSchema } from "@clientdb/fixtures";
import { generateId } from "@clientdb/schema";
import { createSession, type SyncEngine } from "@clientdb/server";
import { issuesPermissions } from "./issuesPermissions";
import { describePg, freshEngine } from "./pg";

const tenant = "default";
const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function setup() {
  const env = await freshEngine(issuesSchema, issuesPermissions);
  cleanups.push(env.close);
  const ids = { alice: generateId(), bob: generateId(), team: generateId(), issue: generateId(), aliceMember: generateId() };
  await env.engine.systemWrite([
    { type: "create", model: "user", id: ids.alice, data: { id: ids.alice, name: "Alice" } },
    { type: "create", model: "user", id: ids.bob, data: { id: ids.bob, name: "Bob" } },
    { type: "create", model: "team", id: ids.team, data: { id: ids.team, name: "T" } },
    { type: "create", model: "teamMember", id: ids.aliceMember, data: { id: ids.aliceMember, userId: ids.alice, teamId: ids.team, role: "admin" } },
    { type: "create", model: "issue", id: ids.issue, data: { id: ids.issue, teamId: ids.team, title: "First", hidden: false, assigneeId: null, updatedAt: 0, archivedAt: null, archivedBy: null } },
  ]);
  await env.engine.idle();
  return { ...env, ids };
}

/** A live connection's packets, flattened to actions. */
async function listen(engine: SyncEngine, viewer: string) {
  const packets: SyncPacket[] = [];
  const connection = await engine.connect({ session: createSession(viewer, { tenant }), clientId: generateId(), send: (packet) => packets.push(packet), planHash: engine.plan.hash });
  cleanups.push(() => connection.close());
  return {
    connection,
    packets,
    actions: () => packets.flatMap((packet) => packet.actions),
    clear: () => packets.splice(0),
  };
}

const rowActions = (actions: readonly SyncAction[], model: string) => actions.filter((action): action is Extract<SyncAction, { type: "upsert" | "delete" }> => (action.type === "upsert" || action.type === "delete") && action.model === model);

describePg("drain and delivery", () => {
  it("delivers row changes to the viewers that hold their tokens, and a membership change as a tokens action", async () => {
    const { engine, ids } = await setup();
    const alice = await listen(engine, ids.alice);
    const bob = await listen(engine, ids.bob);
    expect(bob.actions()).toEqual([{ type: "tokens", add: ["authenticated|*", "public|*", `user|${ids.bob}`], remove: [] }]);
    const second = generateId();
    await engine.systemWrite([{ type: "create", model: "issue", id: second, data: { id: second, teamId: ids.team, title: "Second", hidden: false, assigneeId: null, updatedAt: 0, archivedAt: null, archivedBy: null } }]);
    await engine.idle();
    expect(rowActions(alice.actions(), "issue").map((action) => [action.type, action.id])).toEqual([["upsert", second]]);
    expect(rowActions(bob.actions(), "issue")).toEqual([]);

    const member = generateId();
    await engine.systemWrite([{ type: "create", model: "teamMember", id: member, data: { id: member, userId: ids.bob, teamId: ids.team, role: "member" } }]);
    await engine.idle();
    const [, granted] = bob.actions().filter((action) => action.type === "tokens");
    expect(granted).toMatchObject({ type: "tokens", remove: [] });
    expect(granted?.type === "tokens" && granted.add).toContain(`team.member|${ids.team}`);
    // The grant follows the membership row in the log: Bob loads what the token grants himself, that row included.
    expect(rowActions(bob.actions(), "issue")).toEqual([]);
    expect(rowActions(bob.actions(), "teamMember")).toEqual([]);
    expect(rowActions(alice.actions(), "teamMember").map((action) => action.id)).toEqual([member]);
  });

  it("captures writes made outside the engine with the capture trigger", async () => {
    const { engine, pool, ids } = await setup();
    const alice = await listen(engine, ids.alice);
    await pool.query(`UPDATE "m_issue" SET "title" = 'Renamed' WHERE "id" = $1`, [ids.issue]);
    await engine.sequenceNow();
    await engine.idle();
    const upserts = rowActions(alice.actions(), "issue");
    expect(upserts).toHaveLength(1);
    expect(upserts[0]).toMatchObject({ type: "upsert", id: ids.issue });
    expect((upserts[0] as Extract<SyncAction, { type: "upsert" }>).row).toContain("Renamed");
  });

  it("deletes a row for viewers whose own facts no longer hold, and keeps it for those who still read it", async () => {
    const { engine, ids } = await setup();
    const bobMember = generateId();
    await engine.systemWrite([{ type: "create", model: "teamMember", id: bobMember, data: { id: bobMember, userId: ids.bob, teamId: ids.team, role: "member" } }]);
    await engine.idle();
    const alice = await listen(engine, ids.alice);
    const bob = await listen(engine, ids.bob);
    await engine.systemWrite([{ type: "update", model: "issue", id: ids.issue, data: { hidden: true } }]);
    await engine.idle();
    expect(rowActions(alice.actions(), "issue").map((action) => action.type)).toEqual(["upsert"]);
    expect(rowActions(bob.actions(), "issue").map((action) => action.type)).toEqual(["delete"]);
  });

  it("revalidates a key: the same digest answers same, another one the key's rows", async () => {
    const { engine, ids } = await setup();
    const session = createSession(ids.alice, { tenant });
    const first = await engine.revalidate(session, { items: [{ key: { model: "issue", field: null, key: null } }] });
    const answer = first.items[0]!;
    expect("actions" in answer && answer.actions.map((action) => action.type === "upsert" && action.id)).toContain(ids.issue);
    expect(first.tokens).toContain(`team.member|${ids.team}`);
    const digest = new Digest();
    const fields = issuesSchema.meta.issue.fieldNames;
    if ("actions" in answer) for (const action of answer.actions) if (action.type === "upsert" && action.model === "issue") digest.add(action.model, action.id, canonicalRow(fields, action.row, action.hidden));
    const second = await engine.revalidate(session, { items: [{ key: { model: "issue", field: null, key: null } }], digests: { "0": digest.toString() } });
    expect(second.items[0]).toEqual({ same: true });
    const bob = await engine.revalidate(createSession(ids.bob, { tenant }), { items: [{ key: { model: "issue", field: null, key: null } }] });
    expect(bob.items[0]).toEqual({ actions: [] });
  });

  it("catches a reconnecting client up from its position with the tokens it had", async () => {
    const { engine, ids } = await setup();
    const alice = await listen(engine, ids.alice);
    const position = alice.connection.position;
    const tokens = [`team.member|${ids.team}`, `team.admin|${ids.team}`];
    alice.connection.close();
    await engine.systemWrite([{ type: "update", model: "issue", id: ids.issue, data: { title: "Later" } }]);
    await engine.idle();
    const packets: SyncPacket[] = [];
    const again = await engine.connect({ session: createSession(ids.alice, { tenant }), clientId: generateId(), send: (packet) => packets.push(packet), since: position, knownTokens: tokens, planHash: engine.plan.hash });
    cleanups.push(() => again.close());
    const actions = packets.flatMap((packet) => packet.actions);
    expect(rowActions(actions, "issue").map((action) => [action.type, action.id])).toEqual([["upsert", ids.issue]]);
  });

  // A child's action logged before a committed change of its parent goes to whoever read it through the parent then,
  // in one batch or another: a client that later reads the parent another way would keep the deleted child.
  it.each([
    ["moved", 1],
    ["moved", 500],
    ["deleted", 1],
    ["deleted", 500],
  ] as const)("routes a child's delete by its parent's state before a later committed change (parent %s, batch %i)", async (parentChange, batchSize) => {
    const env = await freshEngine(issuesSchema, issuesPermissions, { batchSize });
    cleanups.push(env.close);
    const { engine, pool } = env;
    const ids = { team: generateId(), other: generateId(), issue: generateId(), comment: generateId() };
    await engine.systemWrite([
      { type: "create", model: "team", id: ids.team, data: { id: ids.team, name: "T" } },
      { type: "create", model: "team", id: ids.other, data: { id: ids.other, name: "U" } },
      { type: "create", model: "issue", id: ids.issue, data: { id: ids.issue, teamId: ids.team, title: "I", hidden: false, assigneeId: null, updatedAt: 0, archivedAt: null, archivedBy: null } },
      { type: "create", model: "comment", id: ids.comment, data: { id: ids.comment, issueId: ids.issue, body: "C" } },
    ]);
    await engine.idle();
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(`DELETE FROM "m_comment" WHERE "id" = $1`, [ids.comment]);
      if (parentChange === "moved") await client.query(`UPDATE "m_issue" SET "teamId" = $2 WHERE "id" = $1`, [ids.issue, ids.other]);
      else await client.query(`DELETE FROM "m_issue" WHERE "id" = $1`, [ids.issue]);
      await client.query("COMMIT");
    } finally {
      client.release();
    }
    await engine.sequenceNow();
    await engine.idle();
    const logged = await pool.query(`SELECT action FROM clientdb.log WHERE action->>'kind' = 'row' AND action->>'model' = 'comment' AND action->>'id' = $1 AND action->'next' = 'null'::jsonb`, [ids.comment]);
    expect(logged.rows).toHaveLength(1);
    expect(logged.rows[0].action.edgeKeys).toContain(`team.member|${ids.team}`);
  });
});
