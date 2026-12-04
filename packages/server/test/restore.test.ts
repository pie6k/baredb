import type pg from "pg";
import { NextRequest } from "next/server";
import { afterEach, expect, it } from "vitest";
import type { SyncPacket } from "@clientdb/core";
import { createDatabaseClient } from "@clientdb/client";
import { issuesSchema } from "@clientdb/fixtures";
import { generateId } from "@clientdb/schema";
import { clientdbHandler, createSession, ResetRequired, type SyncEngine } from "@clientdb/server";
import { framecastPermissions, framecastSchema, seedFramecast } from "./framecast";
import { issuesPermissions } from "./issuesPermissions";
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

async function connects(engine: SyncEngine, viewer: string, since: string | null = null, known?: SyncPacket[]) {
  const packets: SyncPacket[] = [];
  const planHash = known?.flatMap((packet) => packet.actions).findLast((action) => action.type === "plan");
  const connection = await engine.connect({
    session: createSession(viewer),
    clientId: "olga",
    send: (packet) => packets.push(packet),
    since,
    knownTokens: known ? tokensIn(known) : [],
    planHash: planHash?.type === "plan" ? planHash.hash : null,
  });
  cleanups.push(() => connection.close());
  return { connection, packets };
}

const until = async (predicate: () => boolean, timeoutMs = 5000) => {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error("timed out waiting for condition");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
};

const lastSyncId = (packets: readonly SyncPacket[]) => packets.filter((packet) => packet.syncId !== null).at(-1)!.syncId!;

const tokensIn = (packets: readonly SyncPacket[]) => {
  const tokens = new Set<string>();
  for (const action of packets.flatMap((packet) => packet.actions)) {
    if (action.type !== "tokens") continue;
    for (const token of action.add) tokens.add(token);
    for (const token of action.remove) tokens.delete(token);
  }
  return [...tokens];
};

const pullMessages = async (engine: SyncEngine, viewer: string, since: string) => {
  const messages: { type: string }[] = [];
  for await (const message of engine.pull({ session: createSession(viewer), clientId: "olga", since, knownTokens: [] })) messages.push(message);
  return messages;
};

/** Copies the app's tables and the engine's schema aside, as a backup would; restoring fires no capture triggers. */
async function backUp(pool: pg.Pool) {
  const tables = (await pool.query(`SELECT schemaname, tablename FROM pg_tables WHERE schemaname IN ('public', 'clientdb')`)).rows.map((row) => `"${row.schemaname}"."${row.tablename}"`);
  await pool.query(`CREATE SCHEMA backup`);
  const copies = tables.map((table, index) => [table, `backup.type${index}`] as const);
  for (const [table, copy] of copies) await pool.query(`CREATE TABLE ${copy} AS SELECT * FROM ${table}`);
  return async () => {
    const client = await pool.connect();
    try {
      await client.query(`SET session_replication_role = replica`);
      for (const [table, copy] of copies) {
        await client.query(`DELETE FROM ${table}`);
        await client.query(`INSERT INTO ${table} SELECT * FROM ${copy}`);
      }
    } finally {
      await client.query(`RESET session_replication_role`);
      client.release();
    }
  };
}

describePg("a server restored from a backup", () => {
  it("makes clients past the backup start over, even once the restored log has grown past their position", async () => {
    const { engine, ids, pool } = await framecast();
    const first = await connects(engine, ids.olga);
    const atBackup = lastSyncId(first.packets);
    const backupHead = Number((await pool.query(`SELECT head FROM clientdb.head WHERE id = 1`)).rows[0].head);

    await engine.systemWrite([{ type: "update", model: "user", id: ids.olga, data: { name: "After the backup" } }]);
    await engine.sequenceNow();
    await first.connection.settled();
    const pastBackup = lastSyncId(first.packets);
    expect(pastBackup).not.toBe(atBackup);

    // The restore: the log and head go back to the backup, and the restored server writes on from there.
    await pool.query(`DELETE FROM clientdb.log WHERE position > $1`, [backupHead]);
    await pool.query(`UPDATE clientdb.head SET head = $1 WHERE id = 1`, [backupHead]);
    await engine.systemWrite([{ type: "update", model: "team", id: ids.studio, data: { name: "Written after the restore" } }]);
    await engine.sequenceNow();

    await expect(connects(engine, ids.olga, pastBackup)).rejects.toThrow(ResetRequired);
    await expect(connects(engine, ids.olga, pastBackup)).rejects.toThrow(/restored/);
    expect((await pullMessages(engine, ids.olga, pastBackup)).map((message) => message.type)).toEqual(["reset"]);

    const before = await connects(engine, ids.olga, atBackup, first.packets);
    expect(before.packets[0]!.actions.some((action) => action.type === "upsert" && action.model === "team" && action.id === ids.studio)).toBe(true);
  });

  it("refuses positions it never issued", async () => {
    const { engine, ids } = await framecast();
    await expect(connects(engine, ids.olga, "not a position")).rejects.toThrow(ResetRequired);
  });

  it("a client that synced past the backup starts over and shows the restored rows, keeping its unsent writes", async () => {
    const env = await freshEngine(issuesSchema, issuesPermissions);
    cleanups.push(env.close);
    await env.engine.stop();
    const tenant = "restore";
    let engine = env.another(issuesPermissions);
    const ids = { bob: generateId(), team: generateId(), first: generateId(), second: generateId() };
    const issue = (id: string, title: string) => ({ type: "create" as const, model: "issue", id, data: { id, teamId: ids.team, title, hidden: false, assigneeId: null, updatedAt: 0, archivedAt: null, archivedBy: null } });
    await engine.systemWrite(
      [
        { type: "create", model: "user", id: ids.bob, data: { id: ids.bob, name: "Bob" } },
        { type: "create", model: "team", id: ids.team, data: { id: ids.team, name: "T" } },
        { type: "create", model: "teamMember", id: generateId(), data: { id: generateId(), userId: ids.bob, teamId: ids.team, role: "member" } },
        issue(ids.first, "Backed up"),
        issue(ids.second, "Second"),
      ],
      { tenant },
    );
    await engine.sequenceNow();
    const handler = () => {
      return clientdbHandler(engine, { session: (request) => ({ viewer: request.headers.get("authorization")!.replace("Bearer ", ""), tenant }) });
    };
    let route = handler();
    let online = true;
    const pulls: string[][] = [];
    const fetchVia: typeof fetch = async (input, init) => {
      if (!online) throw new TypeError("fetch failed");
      const request = new NextRequest(input instanceof URL ? input : String(input), init as ConstructorParameters<typeof NextRequest>[1]);
      const response = await (request.method === "GET" ? route.GET(request) : route.POST(request));
      if (request.nextUrl.pathname.endsWith("/pull")) pulls.push((await response.clone().text()).trim().split("\n").map((line) => JSON.parse(line).type));
      return response;
    };
    const bob = createDatabaseClient({ schema: issuesSchema, url: "http://app.test/api/sync", token: () => ids.bob, fetch: fetchVia, focusTarget: new EventTarget() });
    cleanups.push(() => bob.$close());
    await bob.$ready();
    const restore = await backUp(env.pool);

    for (let i = 0; i < 3; i++) await engine.systemWrite([{ type: "update", model: "issue", id: ids.first, data: { title: `After the backup ${i}` } }], { tenant });
    await engine.sequenceNow();
    await bob.$sync();
    expect(bob.issue.get(ids.first)?.title).toBe("After the backup 2");

    online = false;
    const offline = bob.issue.create({ teamId: ids.team, title: "Written offline" });
    await restore();
    engine = env.another(issuesPermissions);
    route = handler();
    for (let i = 0; i < 4; i++) await engine.systemWrite([{ type: "update", model: "issue", id: ids.second, data: { title: `After the restore ${i}` } }], { tenant });
    await engine.sequenceNow();

    online = true;
    pulls.length = 0;
    await bob.$sync();
    await until(() => bob.$pendingCount === 0);
    // A new server instance asks for the client's interest set first.
    expect(pulls.filter((lines) => lines[0] !== "interestUnknown")[0]).toEqual(["reset"]);
    expect(bob.issue.get(ids.first)?.title).toBe("Backed up");
    expect(bob.issue.get(ids.second)?.title).toBe("After the restore 3");
    expect(bob.issue.get(offline.id)?.title).toBe("Written offline");
    await engine.systemWrite([{ type: "update", model: "issue", id: ids.first, data: { title: "Edited after the restore" } }], { tenant });
    await engine.sequenceNow();
    await bob.$sync();
    expect(bob.issue.get(ids.first)?.title).toBe("Edited after the restore");
  });
});
