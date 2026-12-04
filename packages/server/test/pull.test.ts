import { NextRequest } from "next/server";
import { afterEach, expect, it } from "vitest";
import { createDatabaseClient, type WireTransaction } from "@clientdb/client";
import { issuesSchema } from "@clientdb/fixtures";
import { generateId } from "@clientdb/schema";
import { clientdbHandler, connectClient, createSession, type SyncEngine } from "@clientdb/server";
import { issuesPermissions } from "./issuesPermissions";
import { describePg, freshEngine } from "./pg";
import { PROTOCOL_VERSION, clientHeaders } from "@clientdb/core";

const tenant = "pull";
const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

const until = async (predicate: () => boolean, timeoutMs = 5000) => {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error("timed out waiting for condition");
    await new Promise((r) => setTimeout(r, 5));
  }
};

async function seed(engine: SyncEngine) {
  const ids = { alice: generateId(), bob: generateId(), team: generateId(), i1: generateId() };
  await engine.systemWrite([
    { type: "create", model: "user", id: ids.alice, data: { id: ids.alice, name: "Alice" } },
    { type: "create", model: "user", id: ids.bob, data: { id: ids.bob, name: "Bob" } },
    { type: "create", model: "team", id: ids.team, data: { id: ids.team, name: "T" } },
    { type: "create", model: "teamMember", id: generateId(), data: { id: generateId(), userId: ids.alice, teamId: ids.team, role: "admin" } },
    { type: "create", model: "teamMember", id: generateId(), data: { id: generateId(), userId: ids.bob, teamId: ids.team, role: "member" } },
    { type: "create", model: "issue", id: ids.i1, data: { id: ids.i1, teamId: ids.team, title: "First", hidden: false, assigneeId: null, updatedAt: 0, archivedAt: null, archivedBy: null } },
  ], { tenant });
  await engine.sequenceNow();
  return ids;
}

/** A serverless deployment: no `engine.start()`, sequencing happens inside requests. */
async function serverless() {
  const env = await freshEngine(issuesSchema, issuesPermissions);
  cleanups.push(env.close);
  await env.engine.stop();
  const engine = env.another(issuesPermissions);
  const ids = await seed(engine);
  // The route module: `export const { GET, POST } = clientdbHandler(engine, { session })`.
  const route = clientdbHandler(engine, {
    session: (request) => {
      const token = request.headers.get("authorization")?.replace("Bearer ", "") ?? new URL(request.url).searchParams.get("token");
      return token ? { viewer: token, tenant } : null;
    },
  });
  let online = true;
  const pulls: string[][] = [];
  // Routes client fetches into the route handlers exactly as Next does (Request in, Response out).
  const fetchVia: typeof fetch = async (input, init) => {
    if (!online) throw new TypeError("fetch failed");
    const request = new NextRequest(input instanceof URL ? input : String(input), init as ConstructorParameters<typeof NextRequest>[1]);
    const response = await (request.method === "GET" ? route.GET(request) : route.POST(request));
    if (request.nextUrl.pathname.endsWith("/pull")) {
      const text = await response.clone().text();
      pulls.push(text.trim().split("\n").map((line) => JSON.parse(line).type));
    }
    return response;
  };
  const focus = new EventTarget();
  const client = (viewerId: string) => {
    const c = createDatabaseClient({ schema: issuesSchema, url: "http://app.test/api/sync", token: () => viewerId, fetch: fetchVia, focusTarget: focus });
    cleanups.push(() => c.$close());
    return c;
  };
  return { env, engine, ids, route, client, focus, pulls, setOnline: (value: boolean) => (online = value) };
}

const tx = (clientId: string, operations: WireTransaction["operations"]): WireTransaction => ({ clientId, clientTransactionId: generateId(), operations });

describePg("socket-free sync (HTTP pull/push, Next.js route handlers)", () => {
  it("Next.js route handlers: auth, NDJSON bootstrap, idempotent writes, pull with confirmations", async () => {
    const { route, ids } = await serverless();
    const req = (path: string, init?: RequestInit & { token?: string | null; clientId?: string; planHash?: string }) =>
      new NextRequest(`http://app.test/api/sync/${path}`, {
        ...init,
        headers: {
          ...(init?.token === null ? {} : { authorization: `Bearer ${init?.token ?? ids.alice}` }),
          "content-type": "application/json",
          ...clientHeaders({ schema: issuesSchema.id, clientId: init?.clientId ?? "next-client", planHash: init?.planHash }),
        },
      } as never);

    expect((await route.GET(req("bootstrap", { token: null }))).status).toBe(401);
    const boot = await route.GET(req("bootstrap"));
    expect(boot.headers.get("content-type")).toBe("application/x-ndjson");
    const lines = (await boot.text()).trim().split("\n").map((l) => JSON.parse(l));
    expect(lines[0].type).toBe("meta");
    expect(lines.at(-1).type).toBe("end");
    const since = lines[0].syncId as string;

    const update = tx("next-client", [{ type: "update", model: "issue", id: ids.i1, data: { title: "From a route handler" } }]);
    const send = async (transactions: unknown[], token?: string) => {
      const response = await route.POST(req("pull", { method: "POST", token, body: JSON.stringify({ sinceSyncId: since, knownTokens: [], transactions }) }));
      return (await response.text()).trim().split("\n").map((l) => JSON.parse(l)).at(-1);
    };
    expect(await send([update])).toMatchObject({ type: "end", confirmed: [update.clientTransactionId], rejected: [] });
    // Sent again (its answer was lost): applied once, confirmed again.
    expect(await send([update])).toMatchObject({ type: "end", confirmed: [update.clientTransactionId], rejected: [] });
    const forbidden = tx("next-client", [{ type: "update", model: "issue", id: ids.i1, data: { hidden: true } }]);
    expect(await send([forbidden], ids.bob)).toMatchObject({ type: "end", rejected: [{ clientTransactionId: forbidden.clientTransactionId, code: "Forbidden" }] });

    const pullFrom = async (clientId: string, pending: string[]) => {
      const body = JSON.stringify({ sinceSyncId: since, knownTokens: lines[0].tokens, pending });
      const pull = await route.POST(req("pull", { method: "POST", clientId, planHash: lines[0].planHash, body }));
      return (await pull.text()).trim().split("\n").map((l) => JSON.parse(l));
    };
    // The writer gets its confirmation; another client of the viewer gets the change.
    const own = await pullFrom("next-client", [update.clientTransactionId]);
    expect(own.at(-1)).toMatchObject({ type: "end", confirmed: [update.clientTransactionId] });
    expect(own[0].plan).toBeUndefined();
    const messages = await pullFrom("other-client", []);
    expect(messages.map((m) => m.type)).toEqual(["meta", "actions", "end"]);
    expect(messages[1].actions.some((a: { type: string; row?: unknown[] }) => a.type === "upsert" && a.row?.[issuesSchema.meta.issue.fieldIndex.title!] === "From a route handler")).toBe(true);
    expect((await route.GET(req("nope"))).status).toBe(404);
  });

  it("socket-free clients: sync on load, push on write, sync on focus, rejections", async () => {
    const { client, ids, focus } = await serverless();
    const alice = client(ids.alice);
    const bob = client(ids.bob);
    await Promise.all([alice.$ready(), bob.$ready()]);
    expect(bob.$status).toBe("online");
    expect(bob.issue.all.map((i) => i.title)).toEqual(["First"]);

    await alice.issue.get(ids.i1)!.update({ title: "Pushed on write" }).confirmed;
    expect(bob.issue.get(ids.i1)!.title).toBe("First");
    focus.dispatchEvent(new Event("focus"));
    await until(() => bob.issue.get(ids.i1)!.title === "Pushed on write");

    const created = alice.issue.create({ teamId: ids.team, title: "Second" });
    await until(() => alice.$pendingCount === 0);
    await bob.$sync();
    expect(bob.issue.get(created.id)?.title).toBe("Second");

    await expect(bob.issue.get(ids.i1)!.update({ hidden: true }).confirmed).rejects.toMatchObject({ rejection: { code: "Forbidden" } });
    expect(bob.issue.get(ids.i1)!.hidden).toBe(false);
  });

  it("works offline, then delivers queued writes exactly once; large catch-ups stream in chunks", async () => {
    const { client, ids, engine, setOnline, pulls } = await serverless();
    const bob = client(ids.bob);
    await bob.$ready();
    setOnline(false);
    const offline = bob.issue.create({ teamId: ids.team, title: "Written offline" });
    await new Promise((r) => setTimeout(r, 20));
    expect(bob.$status).toBe("offline");
    expect(bob.$pendingCount).toBe(1);
    setOnline(true);
    await bob.$sync();
    await bob.$sync();
    expect(bob.$pendingCount).toBe(0);
    const count = await engine.pool.query(`SELECT count(*)::int AS n FROM m_issue WHERE id = $1`, [offline.id]);
    expect(count.rows[0].n).toBe(1);

    const many = Array.from({ length: 2500 }, (_, i) => {
      const id = generateId();
      return { type: "create" as const, model: "issue", id, data: { id, teamId: ids.team, title: `bulk ${i}`, hidden: false, assigneeId: null, updatedAt: i, archivedAt: null, archivedBy: null } };
    });
    await engine.systemWrite(many, { tenant });
    pulls.length = 0;
    await bob.$sync();
    expect(bob.issue.count).toBe(2502);
    expect(pulls[0]!.filter((t) => t === "actions").length).toBeGreaterThan(1);
  });

  it("concurrent serverless invocations sequence safely: contiguous ids, each transaction once", async () => {
    const { env, ids } = await serverless();
    const instances = Array.from({ length: 4 }, () => env.another(issuesPermissions));
    const transactions = Array.from({ length: 200 }, (_, i) => tx(`client-${i % 7}`, [{ type: "update", model: "issue", id: ids.i1, data: { title: `concurrent ${i}`, updatedAt: i } }]));
    await Promise.all(transactions.map((t, i) => instances[i % instances.length]!.push({ session: createSession(ids.alice, { tenant }), clientId: t.clientId, transactions: [t] })));
    await Promise.all(instances.map((e) => e.sequenceNow()));
    expect((await env.pool.query(`SELECT count(*)::int AS n FROM clientdb.changes`)).rows[0].n).toBe(0);
    const log = await env.pool.query(`SELECT position, action FROM clientdb.log ORDER BY position`);
    const positions = log.rows.map((r) => Number(r.position));
    expect(positions).toEqual(Array.from({ length: positions.length }, (_, i) => positions[0]! + i));
    const logged = log.rows.filter((r) => r.action.kind === "confirm").map((r) => r.action.transactionId);
    expect(new Set(logged).size).toBe(logged.length);
    expect(logged.sort()).toEqual(transactions.map((t) => t.clientTransactionId).sort());
    // The final title is the last committed write, and a bootstrap agrees with the table.
    const row = await env.pool.query(`SELECT title FROM m_issue WHERE id = $1`, [ids.i1]);
    const pulled = [];
    for await (const m of instances[0]!.bootstrap(createSession(ids.bob, { tenant }))) pulled.push(m);
    const issue = pulled.flatMap((m) => (m.type === "rows" && m.model === "issue" ? m.rows : [])).find((values) => values[0] === ids.i1);
    expect(issue?.[issuesSchema.meta.issue.fieldIndex.title!]).toBe(row.rows[0].title);
  });

  it("WebSocket clients on a long-running engine see writes pushed through serverless instances", async () => {
    const env = await freshEngine(issuesSchema, issuesPermissions);
    cleanups.push(env.close);
    const ids = await seed(env.engine);
    await env.engine.idle();
    const live = await connectClient(env.engine, { schema: issuesSchema, tenant: tenant, viewer: ids.bob });
    const lambda = env.another(issuesPermissions);
    await lambda.push({ session: createSession(ids.alice, { tenant }), clientId: "lambda", transactions: [tx("lambda", [{ type: "update", model: "issue", id: ids.i1, data: { title: "From a lambda" } }])] });
    await until(() => live.db.issue.get(ids.i1)?.title === "From a lambda");
  });
});
