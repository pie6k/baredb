import { afterEach, expect, it } from "vitest";
import type { SyncAction, SyncPacket } from "@clientdb/core";
import { createSchema, declareClaim, model, t } from "@clientdb/schema";
import { createSession, defineModelRules, definePermissions, defineRule, type Connection, type SyncEngine } from "@clientdb/server";
import { describePg, freshEngine } from "./pg";

const $staff = declareClaim("staff");

const user = model({ name: t.string() }, { load: "eager" });
const team = model({ name: t.string() }, { load: "eager" });
const membership = model({ team: t.belongsTo("team", { inverse: "memberships" }), user: t.belongsTo("user", { inverse: "memberships" }) }, { load: "eager" });
const task = model({ team: t.belongsTo("team", { inverse: "tasks" }), title: t.string() }, { load: "eager" });
const schema = createSchema({ user, team, membership, task }, { viewer: "user" });

const isMember = defineRule(schema, "team", (row, $) => row.memberships.some((member) => member.userId.is($.viewer.id)));

const permissions = definePermissions(schema, [
  defineModelRules(schema, "user", { read: (_row, $) => $.authenticated }),
  defineModelRules(schema, "team", { read: (row, $) => $.anyOf({ member: isMember(row), staff: $staff }) }),
  defineModelRules(schema, "membership", { read: (row, $) => $.canRead(row.team, { except: ["staff"] }) }),
  defineModelRules(schema, "task", { read: (row, $) => $.canRead(row.team), create: { when: (row) => isMember(row.team) } }),
]);

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function world(onDeliver?: (connection: Connection, packet: SyncPacket) => void) {
  const env = await freshEngine(schema, permissions, onDeliver ? { onDeliver } : {});
  cleanups.push(env.close);
  const engine = env.engine;
  await engine.systemWrite([
    { type: "create", model: "user", id: "ann", data: { id: "ann", name: "Ann" } },
    { type: "create", model: "user", id: "bob", data: { id: "bob", name: "Bob" } },
    { type: "create", model: "user", id: "cat", data: { id: "cat", name: "Cat" } },
    { type: "create", model: "team", id: "red", data: { id: "red", name: "Red" } },
    { type: "create", model: "team", id: "blue", data: { id: "blue", name: "Blue" } },
    { type: "create", model: "membership", id: "ann-red", data: { id: "ann-red", teamId: "red", userId: "ann" } },
    { type: "create", model: "membership", id: "bob-red", data: { id: "bob-red", teamId: "red", userId: "bob" } },
    { type: "create", model: "membership", id: "cat-blue", data: { id: "cat-blue", teamId: "blue", userId: "cat" } },
  ]);
  await engine.sequenceNow();
  return engine;
}

async function connect(engine: SyncEngine, viewer: string, options: { claims?: ReturnType<typeof $staff>[]; clientId?: string } = {}) {
  const packets: SyncPacket[] = [];
  const connection = await engine.connect({ session: createSession(viewer, { claims: options.claims ?? [] }), clientId: options.clientId ?? viewer, send: (packet) => packets.push(packet) });
  cleanups.push(() => connection.close());
  return { connection, packets };
}

const upserts = (packets: readonly SyncPacket[], model: string, id: string) => {
  return packets.flatMap((packet) => packet.actions).filter((action): action is Extract<SyncAction, { type: "upsert" }> => action.type === "upsert" && action.model === model && action.id === id);
};

/** Keeps the connection's deliveries queued (as behind a slow one) until `release` is called. */
function blockDeliveries(connection: Connection) {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  void connection.enqueue(() => gate);
  return release;
}

const settledIndex = (connection: Connection) => expect([...connection.indexed].sort()).toEqual([...connection.groups].sort());

describePg("fanout", () => {
  it("delivers a batch only to the connections of its groups", async () => {
    const delivered = new Set<Connection>();
    const engine = await world((connection) => delivered.add(connection));
    const ann = await connect(engine, "ann");
    const cat = await connect(engine, "cat");
    delivered.clear();
    await engine.systemWrite([{ type: "create", model: "task", id: "t1", data: { id: "t1", teamId: "red", title: "Red task" } }]);
    await engine.sequenceNow();
    await ann.connection.settled();
    await cat.connection.settled();
    expect(upserts(ann.packets, "task", "t1")).toHaveLength(1);
    expect(delivered.has(ann.connection)).toBe(true);
    expect(delivered.has(cat.connection)).toBe(false);
    expect(engine.fanout.recipients({ syncId: 0, nonce: "", tenantId: "default", clientId: null, clientTransactionId: null, actions: [{ kind: "invalidate", model: "task", groups: [] }] }).size).toBe(2);
  });

  it("shares one packet between connections that see the same rows, and gives the writer its own with the confirmation", async () => {
    const engine = await world();
    const ann = await connect(engine, "ann");
    const bob = await connect(engine, "bob");
    await bob.connection.mutate([{ clientId: "bob", clientTransactionId: "tx1", operations: [{ type: "create", model: "task", id: "t2", data: { id: "t2", teamId: "red", title: "From Bob" } }] }]);
    await engine.sequenceNow();
    await ann.connection.settled();
    await bob.connection.settled();
    const annPacket = ann.packets.find((packet) => upserts([packet], "task", "t2").length)!;
    const bobPacket = bob.packets.find((packet) => upserts([packet], "task", "t2").length)!;
    expect(bobPacket.confirmed).toEqual(["tx1"]);
    expect(annPacket.confirmed).toEqual([]);
    expect(annPacket).not.toBe(bobPacket);

    const cal = await connect(engine, "bob", { clientId: "bob-2" });
    await engine.systemWrite([{ type: "update", model: "task", id: "t2", data: { title: "Renamed" } }]);
    await engine.sequenceNow();
    for (const connection of [ann.connection, bob.connection, cal.connection]) await connection.settled();
    expect(ann.packets.at(-1)).toBe(bob.packets.at(-1));
    expect(cal.packets.at(-1)).toBe(bob.packets.at(-1));
  });

  it("routes the rows of a group to a connection whose group change is published but not yet delivered", async () => {
    const engine = await world();
    const cat = await connect(engine, "cat");
    const release = blockDeliveries(cat.connection);
    await engine.systemWrite([{ type: "create", model: "membership", id: "cat-red", data: { id: "cat-red", teamId: "red", userId: "cat" } }]);
    await engine.sequenceNow();
    await engine.systemWrite([{ type: "create", model: "task", id: "t3", data: { id: "t3", teamId: "red", title: "Right after" } }]);
    await engine.sequenceNow();
    release();
    await cat.connection.settled();
    // The rows loaded for the new group may include the task too; its own batch must reach Cat regardless.
    const ownBatch = cat.packets.find((packet) => upserts([packet], "task", "t3").length && !packet.actions.some((action) => action.type === "groups"));
    expect(ownBatch).toBeDefined();
    expect(upserts(cat.packets, "team", "red")).toHaveLength(1);
    settledIndex(cat.connection);
  });

  it("stops routing a group's batches to a connection that left it", async () => {
    const engine = await world();
    const ann = await connect(engine, "ann");
    const before = [...ann.connection.indexed];
    await engine.systemWrite([{ type: "delete", model: "membership", id: "ann-red" }]);
    await engine.sequenceNow();
    await ann.connection.settled();
    settledIndex(ann.connection);
    expect(ann.connection.indexed.size).toBeLessThan(before.length);
    const count = ann.packets.length;
    await engine.systemWrite([{ type: "create", model: "task", id: "t4", data: { id: "t4", teamId: "red", title: "Not for Ann" } }]);
    await engine.sequenceNow();
    await ann.connection.settled();
    expect(ann.packets.length).toBe(count);
  });

  it("routes the rows of a claim's groups from the moment the session gains it", async () => {
    const engine = await world();
    const cat = await connect(engine, "cat");
    const release = blockDeliveries(cat.connection);
    const updated = engine.updateSession(cat.connection, createSession("cat", { claims: [$staff()] }));
    await engine.systemWrite([{ type: "update", model: "team", id: "red", data: { name: "Red 2" } }]);
    await engine.sequenceNow();
    release();
    await updated;
    await cat.connection.settled();
    // The claim's packet loads the team as it is now; the rename's own batch must reach Cat as well.
    const renamed = cat.packets.filter((packet) => packet.syncId !== null && upserts([packet], "team", "red").length);
    expect(renamed.flatMap((packet) => upserts([packet], "team", "red")).map((action) => action.row)).toContainEqual(expect.arrayContaining(["Red 2"]));
    settledIndex(cat.connection);

    await engine.updateSession(cat.connection, createSession("cat"));
    settledIndex(cat.connection);
  });

  it("forgets every index entry of a closed connection", async () => {
    const engine = await world();
    const ann = await connect(engine, "ann");
    ann.connection.close();
    await engine.systemWrite([{ type: "create", model: "task", id: "t5", data: { id: "t5", teamId: "red", title: "Nobody" } }]);
    await engine.sequenceNow();
    expect(ann.connection.indexed.size).toBe(0);
    expect(engine.fanout.recipients({ syncId: 0, nonce: "", tenantId: "default", clientId: "ann", clientTransactionId: null, actions: [{ kind: "invalidate", model: "task", groups: [] }] }).size).toBe(0);
  });
});
