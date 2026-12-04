import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import pg from "pg";
import { NextRequest } from "next/server";
import { afterEach, expect, it } from "vitest";
import { createDatabaseClient } from "@clientdb/client";
import { issuesSchema } from "@clientdb/fixtures";
import { createSchema, generateId, model, t } from "@clientdb/schema";
import { clientdbHandler, connectClient, createEngine, createSyncServer, definePermissions, requestToken, type SyncEngine } from "@clientdb/server";
import { issuesPermissions } from "./issuesPermissions";
import { describePg, freshEngine } from "./pg";

const tenant = "retention";
const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const until = async (predicate: () => boolean | Promise<boolean>, timeoutMs = 5000) => {
  const start = Date.now();
  while (!(await predicate())) {
    if (Date.now() - start > timeoutMs) throw new Error("timed out waiting for condition");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
};

const DAY = 86_400_000;

async function seed(engine: SyncEngine) {
  const ids = { alice: generateId(), bob: generateId(), team: generateId(), first: generateId(), second: generateId() };
  const issue = (id: string, title: string) => ({ type: "create" as const, model: "issue", id, data: { id, teamId: ids.team, title, hidden: false, assigneeId: null, updatedAt: 0, archivedAt: null, archivedBy: null } });
  await engine.systemWrite(
    [
      { type: "create", model: "user", id: ids.alice, data: { id: ids.alice, name: "Alice" } },
      { type: "create", model: "user", id: ids.bob, data: { id: ids.bob, name: "Bob" } },
      { type: "create", model: "team", id: ids.team, data: { id: ids.team, name: "T" } },
      { type: "create", model: "teamMember", id: generateId(), data: { id: generateId(), userId: ids.alice, teamId: ids.team, role: "admin" } },
      { type: "create", model: "teamMember", id: generateId(), data: { id: generateId(), userId: ids.bob, teamId: ids.team, role: "member" } },
      issue(ids.first, "First"),
      issue(ids.second, "Second"),
    ],
    { tenant },
  );
  await engine.sequenceNow();
  return ids;
}

const age = (engine: SyncEngine, table: "clientdb.log" | "clientdb.transactions") => {
  return engine.pool.query(`UPDATE ${table} SET created_at = now() - interval '2 hours'`);
};
const logIds = async (engine: SyncEngine) => {
  return (await engine.pool.query(`SELECT position FROM clientdb.log ORDER BY position`)).rows.map((row) => Number(row.position));
};
const head = async (engine: SyncEngine) => {
  return Number((await engine.pool.query(`SELECT head FROM clientdb.head`)).rows[0].head);
};

it("validates retention periods", () => {
  const database = new pg.Pool({ connectionString: "postgres://127.0.0.1:1/none" });
  cleanups.push(() => database.end());
  const engine = (retention: unknown) => {
    return createEngine({ schema: issuesSchema, permissions: issuesPermissions, database, retention: retention as never });
  };
  expect(() => engine({ log: "30d", archived: "12h" })).not.toThrow();
  expect(() => engine({ log: "1.5h" })).not.toThrow();
  expect(() => engine({ log: "30m" })).toThrow(`createEngine: retention.log takes a period such as "30d" or "12h" (got "30m")`);
  expect(() => engine({ archived: 30 })).toThrow(`createEngine: retention.archived takes a period such as "30d" or "12h" (got 30)`);
  expect(() => engine({ archived: "0d" })).toThrow("createEngine: retention.archived must be longer than zero");
  expect(() => engine({ log: "0.5h" })).toThrow(`createEngine: retention.log must be at least "1h"`);
  expect(() => engine({ log: "30d", transactions: "7d" })).toThrow("createEngine: retention.transactions must be at least retention.log");
  // retention.log defaults to "30d".
  expect(() => engine({ transactions: "7d" })).toThrow("createEngine: retention.transactions must be at least retention.log");
  expect(() => engine({ log: "1d", transactions: "7d" })).not.toThrow();
});

describePg("retention", () => {
  it("prunes log entries older than retention.log (never the newest, nor the one before it) and transaction ids older than retention.transactions", async () => {
    const env = await freshEngine(issuesSchema, issuesPermissions, { retention: { log: "1h", transactions: "1h" } });
    cleanups.push(env.close);
    const { engine } = env;
    const ids = await seed(engine);
    const { createSession } = await import("@clientdb/server");
    const transaction = { clientId: "alice-client", clientTransactionId: generateId(), operations: [{ type: "update" as const, model: "issue", id: ids.first, data: { title: "Renamed" } }] };
    expect(await engine.mutate({ session: createSession(ids.alice, { tenant }), clientId: "alice-client" }, transaction)).toEqual({ ok: true });
    await engine.sequenceNow();

    expect(await engine.prune()).toEqual({ logEntries: 0, transactions: 0, archived: {}, archivedKept: {} });
    await age(engine, "clientdb.log");
    await age(engine, "clientdb.transactions");
    const before = await logIds(engine);
    const result = await engine.prune();
    expect(result).toEqual({ logEntries: before.length - 2, transactions: 1, archived: {}, archivedKept: {} });
    expect(await logIds(engine)).toEqual([(await head(engine)) - 1, await head(engine)]);

    await engine.systemWrite([{ type: "update", model: "issue", id: ids.second, data: { title: "Later" } }], { tenant });
    await engine.sequenceNow();
    await age(engine, "clientdb.log");
    await engine.prune();
    expect(await logIds(engine)).toEqual([(await head(engine)) - 1, await head(engine)]);
    // Resends based before the pruned id's head may have been applied.
    const horizon = Number((await engine.pool.query(`SELECT transactions_horizon FROM clientdb.head`)).rows[0].transactions_horizon);
    expect(horizon).toBeGreaterThan(0);
    expect(await engine.mutate({ session: createSession(ids.alice, { tenant }), clientId: "alice-client" }, { ...transaction, baseSyncId: `${horizon - 1}-any` })).toMatchObject({ ok: false, rejection: { code: "Stale" } });
    expect(await engine.mutate({ session: createSession(ids.alice, { tenant }), clientId: "alice-client" }, { ...transaction, clientTransactionId: generateId(), baseSyncId: `${horizon}-any` })).toEqual({ ok: true });
  });

  it("prunes from start() in the background", async () => {
    const env = await freshEngine(issuesSchema, issuesPermissions);
    cleanups.push(env.close);
    const ids = await seed(env.engine);
    for (const title of ["a", "b", "c"]) await env.engine.systemWrite([{ type: "update", model: "issue", id: ids.first, data: { title } }], { tenant });
    await env.engine.sequenceNow();
    await env.engine.stop();
    expect((await logIds(env.engine)).length).toBeGreaterThan(2);
    await age(env.engine, "clientdb.log");
    const pruning = env.another(issuesPermissions, { retention: { log: "1h" } });
    await pruning.start();
    pruning.wake();
    await until(async () => (await logIds(pruning)).length === 2);
  });

  it("an HTTP client behind the pruned log revalidates what it holds and keeps its unsent writes", async () => {
    const env = await freshEngine(issuesSchema, issuesPermissions);
    cleanups.push(env.close);
    await env.engine.stop();
    const engine = env.another(issuesPermissions, { retention: { log: "1h" } });
    const ids = await seed(engine);
    const route = clientdbHandler(engine, {
      session: (request) => {
        const token = request.headers.get("authorization")?.replace("Bearer ", "");
        return token ? { viewer: token, tenant } : null;
      },
    });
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
    expect(bob.issue.count).toBe(2);

    online = false;
    const offline = bob.issue.create({ teamId: ids.team, title: "Written offline" });
    await until(() => bob.$status === "offline");
    const third = generateId();
    await engine.systemWrite([{ type: "update", model: "issue", id: ids.first, data: { title: "Renamed meanwhile" } }], { tenant });
    await engine.systemWrite(
      [
        { type: "delete", model: "issue", id: ids.second },
        { type: "create", model: "issue", id: third, data: { id: third, teamId: ids.team, title: "Third", hidden: false, assigneeId: null, updatedAt: 0, archivedAt: null, archivedBy: null } },
      ],
      { tenant },
    );
    await engine.sequenceNow();
    await age(engine, "clientdb.log");
    expect((await engine.prune()).logEntries).toBeGreaterThan(0);

    online = true;
    pulls.length = 0;
    await bob.$sync();
    await until(() => bob.$pendingCount === 0);
    expect(pulls[0]).toEqual(["revalidate"]);
    expect(bob.issue.all.map((issue) => issue.title).sort()).toEqual(["Renamed meanwhile", "Third", "Written offline"]);
    expect(bob.issue.get(ids.second)).toBeUndefined();
    const rows = await engine.pool.query(`SELECT count(*)::int AS n FROM m_issue WHERE id = $1`, [offline.id]);
    expect(rows.rows[0].n).toBe(1);
  });

  it("a WebSocket client behind the pruned log revalidates what it holds, reconnects and sends its unsent writes", async () => {
    const env = await freshEngine(issuesSchema, issuesPermissions, { retention: { log: "1h" } });
    cleanups.push(env.close);
    const { engine } = env;
    const ids = await seed(engine);
    const sync = createSyncServer(engine, {
      session: (request) => {
        return { viewer: requestToken(request) ?? null, tenant };
      },
    });
    const server: Server = createServer();
    sync.attach(server);
    await new Promise<void>((resolve) => server.listen(0, resolve));
    cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
    cleanups.push(() => sync.close());
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/sync`;
    const bob = createDatabaseClient({ schema: issuesSchema, url, live: true, token: () => ids.bob, reconnect: { minDelayMs: 20, maxDelayMs: 100 } });
    cleanups.push(() => bob.$close());
    await bob.$ready();
    expect(bob.issue.count).toBe(2);

    bob.$goOffline();
    await until(() => bob.$status === "offline");
    const offline = bob.issue.create({ teamId: ids.team, title: "Written offline" });
    await engine.systemWrite([{ type: "update", model: "issue", id: ids.first, data: { title: "Renamed meanwhile" } }], { tenant });
    await engine.systemWrite([{ type: "delete", model: "issue", id: ids.second }], { tenant });
    await engine.idle();
    await age(engine, "clientdb.log");
    expect((await engine.prune()).logEntries).toBeGreaterThan(0);

    bob.$reconnectNow();
    await until(() => bob.$status === "online" && bob.$pendingCount === 0 && bob.issue.get(ids.second) === undefined);
    expect(bob.issue.all.map((issue) => issue.title).sort()).toEqual(["Renamed meanwhile", "Written offline"]);
    const rows = await engine.pool.query(`SELECT count(*)::int AS n FROM m_issue WHERE id = $1`, [offline.id]);
    expect(rows.rows[0].n).toBe(1);
  });

  it("deletes rows archived longer than retention.archived, with the rows that cascade from them, and the deletes sync", async () => {
    const env = await freshEngine(issuesSchema, issuesPermissions, { retention: { archived: "1d" } });
    cleanups.push(env.close);
    const { engine } = env;
    await engine.prune();
    const ids = await seed(engine);
    const comment = generateId();
    await engine.systemWrite(
      [
        { type: "create", model: "comment", id: comment, data: { id: comment, issueId: ids.first, body: "on an old issue" } },
        { type: "update", model: "issue", id: ids.first, data: { archivedAt: Date.now() - 2 * DAY } },
        { type: "update", model: "issue", id: ids.second, data: { archivedAt: Date.now() } },
      ],
      { tenant },
    );
    await engine.idle();
    const alice = await connectClient(engine, { schema: issuesSchema, tenant, viewer: ids.alice });
    cleanups.push(() => alice.disconnect());
    expect(alice.db.issue.archived.count).toBe(2);

    await expect(engine.migrationPlan()).resolves.toMatchObject({ prune: { archived: { issue: 1 } } });
    expect(await engine.prune()).toEqual({ logEntries: 0, transactions: 0, archived: { issue: 1 }, archivedKept: {} });
    await until(() => alice.db.issue.archived.count === 1);
    expect(alice.db.issue.archived.all.map((issue) => issue.id)).toEqual([ids.second]);
    expect((await engine.pool.query(`SELECT count(*)::int AS n FROM m_comment`)).rows[0].n).toBe(0);
  });

  it("keeps archived rows a restricting relation still points at", async () => {
    const folder = model({ name: t.string() }, { archivable: true });
    const document = model({ folder: t.belongsTo("folder", { inverse: "documents", onDelete: "restrict" }), title: t.string() });
    const user = model({ name: t.string() });
    const schema = createSchema({ user, folder, document });
    const env = await freshEngine(schema, definePermissions(schema, [], { strict: false }), { retention: { archived: "1d" } });
    cleanups.push(env.close);
    const { engine } = env;
    await engine.prune();
    const [kept, purged, documentId] = [generateId(), generateId(), generateId()];
    const old = Date.now() - 2 * DAY;
    await engine.systemWrite(
      [
        { type: "create", model: "folder", id: kept, data: { id: kept, name: "Referenced", archivedAt: old, archivedBy: null } },
        { type: "create", model: "folder", id: purged, data: { id: purged, name: "Unreferenced", archivedAt: old, archivedBy: null } },
        { type: "create", model: "document", id: documentId, data: { id: documentId, folderId: kept, title: "Still here" } },
      ],
      { tenant },
    );
    expect(await engine.prune()).toEqual({ logEntries: 0, transactions: 0, archived: { folder: 1 }, archivedKept: { folder: 1 } });
    expect((await engine.pool.query(`SELECT id FROM m_folder`)).rows.map((row) => row.id)).toEqual([kept]);
  });
});
