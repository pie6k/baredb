import { afterEach, expect, it } from "vitest";
import type { SyncAction, SyncPacket } from "@clientdb/core";
import { createSession, type Connection, type SyncEngine } from "@clientdb/server";
import { framecastPermissions, framecastSchema, seedFramecast } from "./framecast";
import { describePg, freshEngine } from "./pg";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function framecast() {
  const env = await freshEngine(framecastSchema, framecastPermissions);
  cleanups.push(env.close);
  await env.engine.stop();
  const ids = await seedFramecast(env.engine);
  await env.engine.sequenceNow();
  return { ...env, ids };
}

/** Olga's live connection, recording what it receives and whether the engine dropped it. */
async function olgaConnects(engine: SyncEngine, olga: string, resume?: { since: number; knownGroups: readonly string[] }) {
  const packets: SyncPacket[] = [];
  const dropped: unknown[] = [];
  const connection = await engine.connect({
    session: createSession(olga),
    clientId: "olga",
    send: (packet) => packets.push(packet),
    abort: (error) => dropped.push(error),
    ...(resume ?? {}),
  });
  cleanups.push(() => connection.close());
  return { connection, packets, dropped };
}

const lastSyncId = (packets: readonly SyncPacket[]) => Number(packets.filter((packet) => packet.syncId !== null).at(-1)!.syncId!);
const groupsOf = (packets: readonly SyncPacket[]) => {
  const groups = new Set<string>();
  for (const action of packets.flatMap((packet) => packet.actions)) {
    if (action.type !== "groups") continue;
    for (const group of action.remove) groups.delete(group);
    for (const group of action.add) groups.add(group);
  }
  return [...groups];
};
const upsertsOf = (packets: readonly SyncPacket[], model: string, id: string) => {
  return packets.flatMap((packet) => packet.actions).filter((action): action is Extract<SyncAction, { type: "upsert" }> => action.type === "upsert" && action.model === model && action.id === id);
};

/** Makes the next call of one of the engine's database steps fail, as a dropped connection or a statement timeout would. */
function failOnce(engine: SyncEngine, method: "grantedRows" | "catchUp") {
  const target = engine as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
  const original = target[method]!.bind(engine);
  let failed = false;
  target[method] = async (...args: unknown[]) => {
    if (!failed) {
      failed = true;
      throw new Error("Connection terminated unexpectedly");
    }
    return original(...args);
  };
}

describePg("a connection whose delivery fails", () => {
  it("is dropped, and the client resuming from its last sync id receives the batch it never got", async () => {
    const { engine, ids } = await framecast();
    const olga = await olgaConnects(engine, ids.olga);
    const before = olga.packets.length;
    failOnce(engine, "grantedRows");

    // One transaction renames Olga and adds her to a new team: delivering it reads the new team's rows, which fails.
    const team = "team-b";
    await engine.systemWrite([
      { type: "update", model: "user", id: ids.olga, data: { name: "Olga Renamed" } },
      { type: "create", model: "team", id: team, data: { id: team, name: "B", slug: "b" } },
      { type: "create", model: "teamMember", id: "team-b-olga", data: { id: "team-b-olga", teamId: team, userId: ids.olga, role: "member" } },
    ]);
    await engine.sequenceNow();
    await olga.connection.settled();
    await engine.systemWrite([{ type: "update", model: "team", id: ids.studio, data: { name: "Studio 2" } }]);
    await engine.sequenceNow();
    await olga.connection.settled();

    expect(olga.dropped).toHaveLength(1);
    expect(olga.connection.closed).toBe(true);
    // Nothing after the failed batch was delivered: the client's position stays before it.
    expect(olga.packets.slice(before)).toEqual([]);

    const resumed = await olgaConnects(engine, ids.olga, { since: lastSyncId(olga.packets), knownGroups: groupsOf(olga.packets) });
    expect(upsertsOf(resumed.packets, "user", ids.olga).at(-1)?.row[2]).toBe("Olga Renamed");
    expect(upsertsOf(resumed.packets, "team", team)).not.toHaveLength(0);
    expect(upsertsOf(resumed.packets, "team", ids.studio).map((upsert) => upsert.row[1])).toEqual(["Studio 2"]);
  });

  it("connect fails as a whole when its catch-up fails, instead of returning a connection that never sent its first packet", async () => {
    const { engine, ids } = await framecast();
    const first = await olgaConnects(engine, ids.olga);
    failOnce(engine, "catchUp");
    await expect(olgaConnects(engine, ids.olga, { since: lastSyncId(first.packets), knownGroups: groupsOf(first.packets) })).rejects.toThrow(/Connection terminated/);
    expect((engine as unknown as { connections: Set<Connection> }).connections.size).toBe(1);
  });
});

describePg("a process that falls behind the log's pruning", () => {
  it("drops its connections that would miss pruned entries; resuming them starts over", async () => {
    const { engine: lagging, ids, pool, another } = await framecast();
    const olga = await olgaConnects(lagging, ids.olga);
    const since = lastSyncId(olga.packets);
    const knownGroups = groupsOf(olga.packets);

    // Another process sequences a batch, and prunes the log through it before the lagging one published it.
    const current = another(framecastPermissions);
    await current.systemWrite([{ type: "update", model: "user", id: ids.olga, data: { name: "Olga Renamed" } }]);
    await current.sequenceNow();
    await pool.query(`DELETE FROM clientdb_log`);
    await current.systemWrite([{ type: "update", model: "team", id: ids.studio, data: { name: "Studio 2" } }]);
    await current.sequenceNow();

    await lagging.sequenceNow();
    await olga.connection.settled();
    expect(olga.dropped).toHaveLength(1);
    expect(olga.packets.filter((packet) => packet.syncId !== null).map((packet) => Number(packet.syncId))).toEqual([since]);
    await expect(olgaConnects(lagging, ids.olga, { since, knownGroups })).rejects.toThrow(/pruned|older/);
  });
});
