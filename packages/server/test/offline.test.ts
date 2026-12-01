import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { IDBFactory } from "fake-indexeddb";
import { afterEach, expect, it } from "vitest";
import { createMemoryLocks, createSyncClient, indexedDbStorage, type TabLocks } from "@clientdb/client";
import { issuesSchema } from "@clientdb/fixtures";
import { generateId, model, schema, t } from "@clientdb/schema";
import { createSyncServer, requestToken, type SyncEngine } from "@clientdb/server";
import { issuesPermissions } from "./issuesPermissions";
import { describePg, freshEngine } from "./pg";

const ids = { alice: generateId(), bob: generateId(), team: generateId(), i1: generateId() };

const until = async (predicate: () => boolean, timeoutMs = 5000) => {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error("timed out waiting for condition");
    await new Promise((r) => setTimeout(r, 5));
  }
};

describePg("IndexedDB persistence and multi-tab", () => {
  const cleanups: (() => Promise<void> | void)[] = [];
  afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  });

  async function boot() {
    const env = await freshEngine(issuesSchema, issuesPermissions);
    cleanups.push(env.close);
    const tenant = "offline";
    await env.engine.systemWrite(tenant, [
      { op: "create", model: "user", id: ids.alice, data: { id: ids.alice, name: "Alice" } },
      { op: "create", model: "user", id: ids.bob, data: { id: ids.bob, name: "Bob" } },
      { op: "create", model: "team", id: ids.team, data: { id: ids.team, name: "T" } },
      { op: "create", model: "teamMember", id: generateId(), data: { id: generateId(), userId: ids.alice, teamId: ids.team, role: "admin" } },
      { op: "create", model: "teamMember", id: generateId(), data: { id: generateId(), userId: ids.bob, teamId: ids.team, role: "member" } },
      { op: "create", model: "issue", id: ids.i1, data: { id: ids.i1, teamId: ids.team, title: "First", hidden: false, assigneeId: null, updatedAt: 1, archivedAt: null, archivedBy: null } },
    ]);
    await env.engine.idle();
    const sync = createSyncServer(env.engine, { authenticate: (request) => ({ tenantId: tenant, viewerId: requestToken(request) }) });
    const server: Server = createServer();
    sync.attach(server);
    await new Promise<void>((resolve) => server.listen(0, resolve));
    cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
    cleanups.push(() => sync.close());
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/sync`;
    const idb = new IDBFactory();
    let fetchCount = 0;
    const bootstrapUrls: string[] = [];
    const countingFetch: typeof fetch = (input, init) => {
      if (String(input).includes("/bootstrap")) fetchCount++, bootstrapUrls.push(String(input));
      return fetch(input, init);
    };
    const client = (viewerId: string, extra: { multiTab?: { name: string; locks: TabLocks }; schema?: typeof issuesSchema; realtime?: boolean } = {}) => {
      const c = createSyncClient({
        schema: extra.schema ?? issuesSchema,
        url,
        auth: () => viewerId,
        viewerId,
        fetch: countingFetch,
        reconnect: { minDelayMs: 20, maxDelayMs: 100 },
        storage: indexedDbStorage({ name: `clientdb:${tenant}:${viewerId}`, schema: extra.schema ?? issuesSchema, indexedDB: idb }),
        multiTab: extra.multiTab,
        realtime: extra.realtime,
      });
      cleanups.push(() => c.close());
      return c;
    };
    return { engine: env.engine, client, idb, bootstrapUrls, bootstraps: () => fetchCount };
  }

  it("persists data and the outbox, loads offline-first and resumes with catch-up", async () => {
    const { client, engine, bootstraps } = await boot();
    const first = client(ids.bob);
    await first.ready();
    expect(bootstraps()).toBe(1);
    first.goOffline();
    await until(() => first.status === "offline");
    const offlineIssue = first.db.issue.create({ teamId: ids.team, title: "Written offline" });
    await new Promise((r) => setTimeout(r, 20));
    await first.close();

    // Someone else changes data while the app is closed.
    const alice = client(ids.alice);
    await alice.ready();
    await alice.db.issue.get(ids.i1)!.update({ title: "Changed while closed" }).confirmed;
    await engine.idle();

    // Reopen: data and the pending write come from IndexedDB (no new bootstrap), then catch up and send.
    const second = client(ids.bob);
    await second.ready("critical");
    expect(bootstraps()).toBe(2); // the second bootstrap was Alice's first run
    expect(second.db.issue.get(offlineIssue.id)?.title).toBe("Written offline");
    await until(() => second.db.issue.get(ids.i1)?.title === "Changed while closed" && second.db.pendingCount === 0);
    await until(() => alice.db.issue.get(offlineIssue.id) !== undefined);
  });

  it("drops stored data when the schema changes", async () => {
    const { client, bootstraps } = await boot();
    const first = client(ids.bob);
    await first.ready();
    await first.close();
    const changed = schema({ ...issuesSchema.models, user: model("user", { id: t.id(), name: t.string(), avatar: t.string().nullable() }) }, () => issuesSchema.edges as never) as unknown as typeof issuesSchema;
    const second = client(ids.bob, { schema: changed });
    await second.ready().catch(() => {});
    expect(bootstraps()).toBe(2);
  });

  it("refetches only models whose stored shape changed", async () => {
    const { client, idb, bootstrapUrls } = await boot();
    const first = client(ids.bob);
    await first.ready();
    await first.close();
    // Pretend the stored `user` rows were written by an app version with another shape of `user`.
    const database = await indexedDbStorage({ name: `clientdb:offline:${ids.bob}`, schema: issuesSchema, indexedDB: idb }).database();
    const tx = database.transaction("meta", "readwrite");
    const store = tx.objectStore("meta");
    const meta = await new Promise<{ modelHashes: Record<string, string> }>((resolve) => (store.get("meta").onsuccess = (e) => resolve((e.target as IDBRequest).result)));
    store.put({ ...meta, modelHashes: { ...meta.modelHashes, user: "older" } }, "meta");
    await new Promise((resolve) => (tx.oncomplete = resolve));
    database.close();

    const second = client(ids.bob);
    await second.ready();
    expect(bootstrapUrls.slice(1)).toEqual([expect.stringContaining("models=user")]);
    expect(second.db.user.get(ids.bob)?.name).toBe("Bob");
    expect(second.db.issue.get(ids.i1)?.title).toBe("First");
  });

  it("shares one connection between tabs and hands over leadership", async () => {
    const { client, engine } = await boot();
    const locks = createMemoryLocks();
    const multiTab = { name: `tabs-${generateId()}`, locks };
    const tabA = client(ids.bob, { multiTab });
    await tabA.ready();
    const tabB = client(ids.bob, { multiTab });
    await tabB.ready("critical");
    await until(() => tabA.role === "leader");
    expect(tabB.role).toBe("follower");

    // Follower writes go through the leader; server changes reach the follower through the leader.
    const fromB = tabB.db.issue.create({ teamId: ids.team, title: "From follower tab" });
    await until(() => tabB.db.pendingCount === 0);
    const alice = client(ids.alice);
    await alice.ready();
    await until(() => alice.db.issue.get(fromB.id) !== undefined);
    await alice.db.issue.get(ids.i1)!.update({ title: "Seen by both tabs" }).confirmed;
    await until(() => tabB.db.issue.get(ids.i1)?.title === "Seen by both tabs" && tabA.db.issue.get(ids.i1)?.title === "Seen by both tabs");

    // Closing the leader promotes the follower, which connects and keeps syncing.
    await tabA.close();
    await until(() => tabB.role === "leader" && tabB.status === "online");
    const afterHandover = tabB.db.issue.create({ teamId: ids.team, title: "After handover" });
    await until(() => tabB.db.pendingCount === 0);
    await until(() => alice.db.issue.get(afterHandover.id) !== undefined);
    await alice.db.issue.get(ids.i1)!.update({ title: "After handover too" }).confirmed;
    await until(() => tabB.db.issue.get(ids.i1)?.title === "After handover too");
    await engine.idle();
  });

  it("socket-free tabs: follower writes are pushed by the leader and follower sync() goes through it", async () => {
    const { client, engine } = await boot();
    const multiTab = { name: `tabs-${generateId()}`, locks: createMemoryLocks() };
    const leader = client(ids.bob, { multiTab, realtime: false });
    await leader.ready();
    const follower = client(ids.bob, { multiTab, realtime: false });
    await follower.ready("critical");
    await until(() => leader.role === "leader");
    const written = follower.db.issue.create({ teamId: ids.team, title: "From a socket-free follower" });
    await until(() => follower.db.pendingCount === 0);
    expect((await engine.pool.query(`SELECT count(*)::int AS n FROM m_issue WHERE id = $1`, [written.id])).rows[0].n).toBe(1);
    const alice = client(ids.alice, { realtime: false });
    await alice.ready();
    await alice.db.issue.get(ids.i1)!.update({ title: "Pulled via the leader" }).confirmed;
    await follower.sync();
    expect(follower.db.issue.get(ids.i1)?.title).toBe("Pulled via the leader");
  });
});
