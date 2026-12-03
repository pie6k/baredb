import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { IDBFactory } from "fake-indexeddb";
import { afterEach, expect, it } from "vitest";
import { createDatabaseClient, createMemoryLocks, indexedDb, type StorageFactory, type TabLocks } from "@clientdb/client";
import { issuesModels, issuesSchema } from "@clientdb/fixtures";
import { createSchema, generateId, model, t } from "@clientdb/schema";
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
    await env.engine.systemWrite([
      { type: "create", model: "user", id: ids.alice, data: { id: ids.alice, name: "Alice" } },
      { type: "create", model: "user", id: ids.bob, data: { id: ids.bob, name: "Bob" } },
      { type: "create", model: "team", id: ids.team, data: { id: ids.team, name: "T" } },
      { type: "create", model: "teamMember", id: generateId(), data: { id: generateId(), userId: ids.alice, teamId: ids.team, role: "admin" } },
      { type: "create", model: "teamMember", id: generateId(), data: { id: generateId(), userId: ids.bob, teamId: ids.team, role: "member" } },
      { type: "create", model: "issue", id: ids.i1, data: { id: ids.i1, teamId: ids.team, title: "First", hidden: false, assigneeId: null, updatedAt: 1, archivedAt: null, archivedBy: null } },
    ], { tenant });
    await env.engine.idle();
    const sync = createSyncServer(env.engine, { session: (request) => ({ viewer: requestToken(request), tenant }) });
    const server: Server = createServer();
    sync.attach(server);
    await new Promise<void>((resolve) => server.listen(0, resolve));
    cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
    cleanups.push(() => sync.close());
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/sync`;
    const idb = new IDBFactory();
    let fetchCount = 0;
    const bootstrapUrls: string[] = [];
    const network = { refuse: (_url: string) => false };
    const countingFetch: typeof fetch = (input, init) => {
      if (network.refuse(String(input))) return Promise.reject(new TypeError("fetch failed"));
      if (String(input).includes("/bootstrap")) fetchCount++, bootstrapUrls.push(String(input));
      return fetch(input, init);
    };
    const client = (
      viewerId: string,
      extra: { multiTab?: { name: string; locks: TabLocks }; schema?: typeof issuesSchema; realtime?: boolean; token?: () => string; storage?: StorageFactory } = {},
    ) => {
      const c = createDatabaseClient({
        schema: extra.schema ?? issuesSchema,
        url,
        token: extra.token ?? (() => viewerId),
        fetch: countingFetch,
        reconnect: { minDelayMs: 20, maxDelayMs: 100 },
        storage: extra.storage ?? indexedDb({ name: `clientdb:${tenant}:${viewerId}`, indexedDB: idb }),
        multiTab: extra.multiTab ?? false,
        live: extra.realtime !== false,
      });
      cleanups.push(() => c.$close());
      return c;
    };
    return { engine: env.engine, client, idb, network, tenant, bootstrapUrls, bootstraps: () => fetchCount };
  }

  it("persists data and the outbox, loads offline-first and resumes with catch-up", async () => {
    const { client, engine, bootstraps } = await boot();
    const first = client(ids.bob);
    await first.$ready();
    expect(bootstraps()).toBe(1);
    first.$goOffline();
    await until(() => first.$status === "offline");
    const offlineIssue = first.issue.create({ teamId: ids.team, title: "Written offline" });
    await new Promise((r) => setTimeout(r, 20));
    await first.$close();

    // Someone else changes data while the app is closed.
    const alice = client(ids.alice);
    await alice.$ready();
    await alice.issue.get(ids.i1)!.update({ title: "Changed while closed" }).confirmed;
    await engine.idle();

    // Reopen: data and the pending write come from IndexedDB (no new bootstrap), then catch up and send.
    const second = client(ids.bob);
    await second.$ready();
    expect(bootstraps()).toBe(2); // the second bootstrap was Alice's first run
    expect(second.issue.get(offlineIssue.id)?.title).toBe("Written offline");
    await until(() => second.issue.get(ids.i1)?.title === "Changed while closed" && second.$pendingCount === 0);
    await until(() => alice.issue.get(offlineIssue.id) !== undefined);
  });

  it("drops stored data when the schema changes", async () => {
    const { client, bootstraps } = await boot();
    const first = client(ids.bob);
    await first.$ready();
    await first.$close();
    const changed = createSchema({ ...issuesModels, user: model({ name: t.string(), avatar: t.string().nullable() }, { load: "eager" }) }) as unknown as typeof issuesSchema;
    const second = client(ids.bob, { schema: changed });
    await second.$ready().catch(() => {});
    await until(() => bootstraps() === 2);
  });

  it("refetches only models whose stored shape changed", async () => {
    const { client, idb, bootstrapUrls } = await boot();
    const first = client(ids.bob);
    await first.$ready();
    await first.$close();
    await markStale(idb, "user");

    const second = client(ids.bob);
    await second.$ready();
    await until(() => second.user.get(ids.bob)?.name === "Bob");
    expect(bootstrapUrls.slice(1)).toEqual([expect.stringContaining("models=user")]);
    expect(second.issue.get(ids.i1)?.title).toBe("First");
  });

  it("shares one connection between tabs and hands over leadership", async () => {
    const { client, engine } = await boot();
    const locks = createMemoryLocks();
    const multiTab = { name: `tabs-${generateId()}`, locks };
    const tabA = client(ids.bob, { multiTab });
    await tabA.$ready();
    const tabB = client(ids.bob, { multiTab });
    await tabB.$ready();
    await until(() => tabA.$role === "leader");
    expect(tabB.$role).toBe("follower");

    // Follower writes go through the leader; server changes reach the follower through the leader.
    const fromB = tabB.issue.create({ teamId: ids.team, title: "From follower tab" });
    await until(() => tabB.$pendingCount === 0);
    const alice = client(ids.alice);
    await alice.$ready();
    await until(() => alice.issue.get(fromB.id) !== undefined);
    await alice.issue.get(ids.i1)!.update({ title: "Seen by both tabs" }).confirmed;
    await until(() => tabB.issue.get(ids.i1)?.title === "Seen by both tabs" && tabA.issue.get(ids.i1)?.title === "Seen by both tabs");

    // Closing the leader promotes the follower, which connects and keeps syncing.
    await tabA.$close();
    await until(() => tabB.$role === "leader" && tabB.$status === "online");
    const afterHandover = tabB.issue.create({ teamId: ids.team, title: "After handover" });
    await until(() => tabB.$pendingCount === 0);
    await until(() => alice.issue.get(afterHandover.id) !== undefined);
    await alice.issue.get(ids.i1)!.update({ title: "After handover too" }).confirmed;
    await until(() => tabB.issue.get(ids.i1)?.title === "After handover too");
    await engine.idle();
  });

  it("socket-free tabs: follower writes are pushed by the leader and follower sync() goes through it", async () => {
    const { client, engine } = await boot();
    const multiTab = { name: `tabs-${generateId()}`, locks: createMemoryLocks() };
    const leader = client(ids.bob, { multiTab, realtime: false });
    await leader.$ready();
    const follower = client(ids.bob, { multiTab, realtime: false });
    await follower.$ready();
    await until(() => leader.$role === "leader");
    const written = follower.issue.create({ teamId: ids.team, title: "From a socket-free follower" });
    await until(() => follower.$pendingCount === 0);
    expect((await engine.pool.query(`SELECT count(*)::int AS n FROM m_issue WHERE id = $1`, [written.id])).rows[0].n).toBe(1);
    const alice = client(ids.alice, { realtime: false });
    await alice.$ready();
    await alice.issue.get(ids.i1)!.update({ title: "Pulled via the leader" }).confirmed;
    await follower.$sync();
    expect(follower.issue.get(ids.i1)?.title).toBe("Pulled via the leader");
  });

  const readAll = (database: IDBDatabase, store: string) =>
    new Promise<unknown[]>((resolve) => (database.transaction(store).objectStore(store).getAll().onsuccess = (e) => resolve((e.target as IDBRequest).result)));

  /** Rewrites the stored hash of `model` as if an app version with another shape of it had written the rows. */
  const markStale = async (idb: IDBFactory, model: string) => {
    const database = await indexedDb({ name: `clientdb:offline:${ids.bob}`, indexedDB: idb })(issuesSchema).database();
    const tx = database.transaction("meta", "readwrite");
    const store = tx.objectStore("meta");
    const meta = await new Promise<{ modelHashes: Record<string, string> }>((resolve) => (store.get("meta").onsuccess = (e) => resolve((e.target as IDBRequest).result)));
    store.put({ ...meta, modelHashes: { ...meta.modelHashes, [model]: "older" } }, "meta");
    await new Promise((resolve) => (tx.oncomplete = resolve));
    database.close();
  };

  it("keeps the outbox when the storage layout is upgraded", async () => {
    const { client, engine, idb, tenant } = await boot();
    const name = `clientdb:${tenant}:${ids.bob}`;
    const first = client(ids.bob);
    await first.$ready();
    first.$goOffline();
    await until(() => first.$status === "offline");
    const written = first.issue.create({ teamId: ids.team, title: "Before the upgrade" });
    await new Promise((r) => setTimeout(r, 20));
    await first.$close();
    const storage = indexedDb({ name, indexedDB: idb })(issuesSchema);
    const entries = await readAll(await storage.database(), "outbox");
    expect(entries).toHaveLength(1);
    await storage.destroy();
    // The layout of an older release (version 1), holding that outbox.
    await new Promise<void>((resolve, reject) => {
      const req = idb.open(name, 1);
      req.onupgradeneeded = () => {
        const old = req.result;
        old.createObjectStore("rows", { keyPath: ["model", "id"] });
        old.createObjectStore("meta");
        const outbox = old.createObjectStore("outbox", { keyPath: "clientTransactionId" });
        for (const entry of entries) outbox.put(entry);
      };
      req.onsuccess = () => {
        req.result.close();
        resolve();
      };
      req.onerror = () => reject(req.error);
    });

    const second = client(ids.bob);
    await second.$ready();
    await until(() => second.issue.get(written.id) !== undefined && second.$pendingCount === 0);
    expect((await engine.pool.query(`SELECT count(*)::int AS n FROM m_issue WHERE id = $1`, [written.id])).rows[0].n).toBe(1);
  });

  it("refetches a stale model until a fetch succeeds, and stores what it fetched", async () => {
    const { client, idb, network } = await boot();
    const first = client(ids.bob);
    await first.$ready();
    await first.$close();
    await markStale(idb, "user");

    network.refuse = (url) => url.includes("models=user");
    const second = client(ids.bob);
    await second.$ready();
    await new Promise((r) => setTimeout(r, 100));
    expect(second.user.get(ids.bob)).toBeUndefined();
    network.refuse = () => false;
    await until(() => second.user.get(ids.bob)?.name === "Bob" && second.$status === "online");
    await second.$close();

    network.refuse = (url) => url.includes("/bootstrap");
    const third = client(ids.bob);
    await third.$ready();
    expect(third.user.get(ids.bob)?.name).toBe("Bob");
  });

  it("followers take the leader's revalidation after the server pruned past their position", async () => {
    const { client, engine, tenant } = await boot();
    const multiTab = { name: `tabs-${generateId()}`, locks: createMemoryLocks() };
    const leader = client(ids.bob, { multiTab, realtime: false });
    await leader.$ready();
    const follower = client(ids.bob, { multiTab, realtime: false });
    await follower.$ready();
    await until(() => leader.$role === "leader");
    expect(follower.issue.get(ids.i1)).toBeDefined();

    // Deleted while nobody pulled, and the log pruned past both tabs' position.
    await engine.systemWrite([{ type: "delete", model: "issue", id: ids.i1 }], { tenant });
    await engine.idle();
    await engine.pool.query(`DELETE FROM clientdb.log WHERE position < (SELECT head FROM clientdb.head WHERE id = 1)`);

    await follower.$sync();
    await until(() => leader.issue.get(ids.i1) === undefined);
    await until(() => follower.issue.get(ids.i1) === undefined);
  });

  it("followers show the new viewer's data after the leader learns the viewer changed", async () => {
    const { client, engine, tenant } = await boot();
    const hidden = generateId();
    await engine.systemWrite([{ type: "create", model: "issue", id: hidden, data: { id: hidden, teamId: ids.team, title: "Admins only", hidden: true, assigneeId: null, updatedAt: 1, archivedAt: null, archivedBy: null } }], { tenant });
    await engine.idle();
    let viewer = ids.bob;
    const token = () => viewer;
    const multiTab = { name: `tabs-${generateId()}`, locks: createMemoryLocks() };
    const leader = client(ids.bob, { multiTab, realtime: false, token });
    await leader.$ready();
    const follower = client(ids.bob, { multiTab, realtime: false, token });
    await follower.$ready();
    await until(() => leader.$role === "leader");
    expect(follower.issue.get(hidden)).toBeUndefined();

    viewer = ids.alice;
    await follower.$sync();
    await until(() => leader.$session.viewerId === ids.alice && leader.issue.get(hidden) !== undefined);
    await until(() => follower.$session.viewerId === ids.alice && follower.issue.get(hidden) !== undefined && follower.issue.get(ids.i1) !== undefined);
  });

  it("a tab opened while the leader's write of a packet is still pending gets that packet", async () => {
    const { client, idb, tenant } = await boot();
    const name = `clientdb:${tenant}:${ids.bob}`;
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    let holding = false;
    const slowWrites: StorageFactory = (schema) => {
      const storage = indexedDb({ name, indexedDB: idb })(schema);
      return { ...storage, write: (delta) => (holding ? held.then(() => storage.write(delta)) : storage.write(delta)) };
    };
    const multiTab = { name: `tabs-${generateId()}`, locks: createMemoryLocks() };
    const leader = client(ids.bob, { multiTab, storage: slowWrites });
    await leader.$ready();
    await until(() => leader.$role === "leader" && leader.$status === "online");

    holding = true;
    const alice = client(ids.alice);
    await alice.$ready();
    await alice.issue.get(ids.i1)!.update({ title: "Written while the tab opened" }).confirmed;
    await until(() => leader.issue.get(ids.i1)?.title === "Written while the tab opened");
    const follower = client(ids.bob, { multiTab });
    await follower.$ready();
    release();
    await until(() => follower.issue.get(ids.i1)?.title === "Written while the tab opened");
  });

  it("$clear() in the leader tab clears every tab and leaves nothing stored", async () => {
    const { client, idb, tenant } = await boot();
    const multiTab = { name: `tabs-${generateId()}`, locks: createMemoryLocks() };
    const leader = client(ids.bob, { multiTab, realtime: false });
    await leader.$ready();
    const follower = client(ids.bob, { multiTab, realtime: false });
    await follower.$ready();
    await until(() => leader.$role === "leader");

    await leader.$clear();
    await until(() => follower.issue.get(ids.i1) === undefined);
    await new Promise((r) => setTimeout(r, 50));
    const storage = indexedDb({ name: `clientdb:${tenant}:${ids.bob}`, indexedDB: idb })(issuesSchema);
    expect(await storage.load()).toBeNull();
    await storage.close();

    await follower.$ready();
    await until(() => follower.issue.get(ids.i1) !== undefined);
  });

  it("$clear() in a follower tab stops the leader writing before storage is cleared", async () => {
    const { client, idb, tenant } = await boot();
    const multiTab = { name: `tabs-${generateId()}`, locks: createMemoryLocks() };
    const leader = client(ids.bob, { multiTab, realtime: false });
    await leader.$ready();
    const follower = client(ids.bob, { multiTab, realtime: false });
    await follower.$ready();
    await until(() => leader.$role === "leader");

    await follower.$clear();
    expect(leader.issue.get(ids.i1)).toBeUndefined();
    const storage = indexedDb({ name: `clientdb:${tenant}:${ids.bob}`, indexedDB: idb })(issuesSchema);
    expect(await storage.load()).toBeNull();
    await storage.close();
  });
});
