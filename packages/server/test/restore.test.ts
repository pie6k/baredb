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

async function connects(engine: SyncEngine, viewer: string, since: string | null = null) {
  const packets: SyncPacket[] = [];
  const connection = await engine.connect({ session: createSession(viewer), clientId: "olga", send: (packet) => packets.push(packet), since });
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

const pullMessages = async (engine: SyncEngine, viewer: string, since: string) => {
  const messages: { t: string }[] = [];
  for await (const message of engine.pull({ session: createSession(viewer), clientId: "olga", since, knownGroups: [] })) messages.push(message);
  return messages;
};

/** Copies every table (and the revision sequence) aside, as a backup would. */
async function backUp(pool: pg.Pool) {
  const tables = (await pool.query(`SELECT tablename FROM pg_tables WHERE schemaname = 'public'`)).rows.map((row) => row.tablename as string);
  await pool.query(`CREATE SCHEMA backup`);
  for (const table of tables) await pool.query(`CREATE TABLE backup."${table}" AS SELECT * FROM public."${table}"`);
  const revision = (await pool.query(`SELECT last_value FROM clientdb_revision`)).rows[0].last_value;
  return async () => {
    for (const table of tables) {
      await pool.query(`DELETE FROM public."${table}"`);
      await pool.query(`INSERT INTO public."${table}" SELECT * FROM backup."${table}"`);
    }
    await pool.query(`SELECT setval('clientdb_revision', $1)`, [revision]);
  };
}

describePg("a server restored from a backup", () => {
  it("makes clients past the backup start over, even once the restored log has grown past their position", async () => {
    const { engine, ids, pool } = await framecast();
    const first = await connects(engine, ids.olga);
    const atBackup = lastSyncId(first.packets);
    const backupHead = Number((await pool.query(`SELECT head FROM clientdb_head WHERE id = 1`)).rows[0].head);

    await engine.systemWrite([{ type: "update", model: "user", id: ids.olga, data: { name: "After the backup" } }]);
    await engine.sequenceNow();
    await first.connection.settled();
    const pastBackup = lastSyncId(first.packets);
    expect(pastBackup).not.toBe(atBackup);

    // The restore: the log and head go back to the backup, and the restored server writes on from there.
    await pool.query(`DELETE FROM clientdb_log WHERE sync_id > $1`, [backupHead]);
    await pool.query(`UPDATE clientdb_head SET head = $1 WHERE id = 1`, [backupHead]);
    await engine.systemWrite([{ type: "update", model: "team", id: ids.studio, data: { name: "Written after the restore" } }]);
    await engine.sequenceNow();

    await expect(connects(engine, ids.olga, pastBackup)).rejects.toThrow(ResetRequired);
    await expect(connects(engine, ids.olga, pastBackup)).rejects.toThrow(/restored/);
    expect((await pullMessages(engine, ids.olga, pastBackup)).map((message) => message.t)).toEqual(["reset"]);

    const before = await connects(engine, ids.olga, atBackup);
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
      if (request.nextUrl.pathname.endsWith("/pull")) pulls.push((await response.clone().text()).trim().split("\n").map((line) => JSON.parse(line).t));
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
    expect(pulls[0]).toEqual(["reset"]);
    expect(bob.issue.get(ids.first)?.title).toBe("Backed up");
    expect(bob.issue.get(ids.second)?.title).toBe("After the restore 3");
    expect(bob.issue.get(offline.id)?.title).toBe("Written offline");
    await engine.systemWrite([{ type: "update", model: "issue", id: ids.first, data: { title: "Edited after the restore" } }], { tenant });
    await engine.sequenceNow();
    await bob.$sync();
    expect(bob.issue.get(ids.first)?.title).toBe("Edited after the restore");
  });
});
