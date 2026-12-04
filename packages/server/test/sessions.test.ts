import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { WebSocket as NodeWebSocket } from "ws";
import { afterEach, expect, it } from "vitest";
import { PROTOCOL_VERSION, type StreamMessage, type SyncAction, type WireTransaction, clientHeaders } from "@clientdb/core";
import { createDatabaseClient, ReadOnlyError } from "@clientdb/client";
import { createSchema, declareClaim, generateId, model, t } from "@clientdb/schema";
import {
  connectClient,
  createFetchHandler,
  createSession,
  createSyncServer,
  defineModelRules,
  definePermissions,
  defineRule,
  requestToken,
  type AccessRemovedEvent,
  type SyncEngine,
  type SyncServerOptions,
  type WriteRejectedEvent,
} from "@clientdb/server";
import { describePg, freshEngine } from "./pg";

const staffClaim = declareClaim("staff");

const user = model({ name: t.string() }, { load: "eager" });
const team = model({ name: t.string() }, { load: "eager" });
const membership = model({ team: t.belongsTo("team", { inverse: "memberships" }), user: t.belongsTo("user", { inverse: "memberships" }) }, { load: "eager" });
const project = model({ team: t.belongsTo("team", { inverse: "projects" }), name: t.string(), secret: t.boolean() }, { load: "eager" });
const task = model({ project: t.belongsTo("project", { inverse: "tasks", eager: true }), title: t.string() });
const note = model({ owner: t.belongsTo("user", { inverse: "notes" }).nullable(), title: t.string() });
const workSchema = createSchema({ user, team, membership, project, task, note }, { viewer: "user" });

const isMember = defineRule(workSchema, "team", (row, $) => row.memberships.some((member) => member.userId.is($.viewer.id)));

const workPermissions = definePermissions(workSchema, [
  defineModelRules(workSchema, "user", { read: (_row, $) => $.authenticated }),
  defineModelRules(workSchema, "team", {
    read: (row, $) => {
      return $.anyOf({ member: isMember(row), staff: $.claim(staffClaim) });
    },
  }),
  defineModelRules(workSchema, "membership", { read: (row, $) => isMember(row.team) }),
  defineModelRules(workSchema, "project", {
    read: (row, $) => $.or(isMember(row.team), $.and($.claim(staffClaim), $.not(row.secret))),
    update: { when: (row) => isMember(row.team), fields: ["name"] },
  }),
  defineModelRules(workSchema, "task", { read: (row, $) => $.canRead(row.project) }),
  defineModelRules(workSchema, "note", {
    read: (row, $) => $.or($.claim(staffClaim), row.ownerId.is($.viewer.id)),
    query: { fields: { title: ["contains"] }, maxLimit: 10 },
  }),
]);

const ids = {
  ann: generateId(),
  bob: generateId(),
  teamA: generateId(),
  teamB: generateId(),
  annInA: generateId(),
  bobInB: generateId(),
  projectA: generateId(),
  projectB: generateId(),
  secretB: generateId(),
  taskA1: generateId(),
  taskA2: generateId(),
  taskB: generateId(),
  secretTask: generateId(),
  onboarding: generateId(),
  roadmap: generateId(),
  annsNote: generateId(),
};

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const until = async (predicate: () => boolean, timeoutMs = 8000) => {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error("timed out waiting for condition");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
};

async function work(options: { onWriteRejected?: (event: WriteRejectedEvent) => void; onAccessRemoved?: (event: AccessRemovedEvent) => void } = {}) {
  const env = await freshEngine(workSchema, workPermissions, { hooks: { onWriteRejected: options.onWriteRejected, onAccessRemoved: options.onAccessRemoved } });
  cleanups.push(env.close);
  await env.engine.systemWrite([
    { type: "create", model: "user", id: ids.ann, data: { id: ids.ann, name: "Ann" } },
    { type: "create", model: "user", id: ids.bob, data: { id: ids.bob, name: "Bob" } },
    { type: "create", model: "team", id: ids.teamA, data: { id: ids.teamA, name: "A" } },
    { type: "create", model: "team", id: ids.teamB, data: { id: ids.teamB, name: "B" } },
    { type: "create", model: "membership", id: ids.annInA, data: { id: ids.annInA, teamId: ids.teamA, userId: ids.ann } },
    { type: "create", model: "membership", id: ids.bobInB, data: { id: ids.bobInB, teamId: ids.teamB, userId: ids.bob } },
    { type: "create", model: "project", id: ids.projectA, data: { id: ids.projectA, teamId: ids.teamA, name: "Site", secret: false } },
    { type: "create", model: "project", id: ids.projectB, data: { id: ids.projectB, teamId: ids.teamB, name: "App", secret: false } },
    { type: "create", model: "project", id: ids.secretB, data: { id: ids.secretB, teamId: ids.teamB, name: "Secret", secret: true } },
    { type: "create", model: "task", id: ids.taskA1, data: { id: ids.taskA1, projectId: ids.projectA, title: "A1" } },
    { type: "create", model: "task", id: ids.taskA2, data: { id: ids.taskA2, projectId: ids.projectA, title: "A2" } },
    { type: "create", model: "task", id: ids.taskB, data: { id: ids.taskB, projectId: ids.projectB, title: "B1" } },
    { type: "create", model: "task", id: ids.secretTask, data: { id: ids.secretTask, projectId: ids.secretB, title: "S1" } },
    { type: "create", model: "note", id: ids.onboarding, data: { id: ids.onboarding, ownerId: null, title: "Onboarding" } },
    { type: "create", model: "note", id: ids.roadmap, data: { id: ids.roadmap, ownerId: null, title: "Roadmap" } },
    { type: "create", model: "note", id: ids.annsNote, data: { id: ids.annsNote, ownerId: ids.ann, title: "Ann's todo" } },
  ]);
  await env.engine.idle();
  return env.engine;
}

const update = (model: string, id: string, data: Record<string, unknown>): WireTransaction => {
  return { clientId: "c1", clientTransactionId: generateId(), operations: [{ type: "update", model, id, data }] };
};

async function lines(response: Response): Promise<StreamMessage[]> {
  return (await response.text())
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as StreamMessage);
}

describePg("claims", () => {
  it("grant reads through $.anyOf, $.or and $.and, with the eager-relation cascade of the rows they grant", async () => {
    const engine = await work();
    const member = await connectClient(engine, { viewer: ids.ann, schema: workSchema });
    expect(member.db.team.all.map((row) => row.name)).toEqual(["A"]);
    expect(member.db.project.get(ids.projectB)).toBeUndefined();
    expect(member.db.project.get(ids.projectA)!.tasks.status).toBe("complete");
    expect(member.db.project.get(ids.projectA)!.tasks.count).toBe(2);

    const staff = await connectClient(engine, { viewer: ids.ann, schema: workSchema, claims: [staffClaim(true)] });
    expect(staff.db.team.all.map((row) => row.name).sort()).toEqual(["A", "B"]);
    // `$.and($.claim(staffClaim), $.not(secret))`: staff see other teams' projects except secret ones.
    expect(staff.db.project.get(ids.projectB)?.name).toBe("App");
    expect(staff.db.project.get(ids.secretB)).toBeUndefined();
    expect(staff.db.project.get(ids.projectB)!.tasks.status).toBe("complete");
    expect(staff.db.project.get(ids.projectB)!.tasks.all.map((row) => row.title)).toEqual(["B1"]);
    // `$.anyOf` with `except`: memberships of other teams stay hidden from staff.
    expect(staff.db.membership.get(ids.bobInB)).toBeUndefined();
    // `$.or($.claim(staffClaim), owner)`.
    await staff.db.note.preload();
    expect(staff.db.note.all.map((row) => row.title).sort()).toEqual(["Ann's todo", "Onboarding", "Roadmap"]);
    await member.db.note.preload();
    expect(member.db.note.all.map((row) => row.title)).toEqual(["Ann's todo"]);

    const notGranted = await connectClient(engine, { viewer: ids.ann, schema: workSchema, claims: [staffClaim(false)] });
    expect(notGranted.db.team.count).toBe(1);
  });

  it("travel in meta, and the session's tokens include them on every request", async () => {
    const engine = await work();
    let staff = true;
    const handler = createFetchHandler(engine, { session: () => ({ viewer: ids.ann, claims: [staffClaim(staff)] }) });
    const granted = await lines(await handler(new Request("http://app/api/sync/bootstrap", { headers: { ...clientHeaders({ schema: engine.schema.id, clientId: "test-client" }) } })));
    expect(granted[0]).toMatchObject({ type: "meta", viewer: { model: "user", id: ids.ann }, claims: { staff: true }, readOnly: false });
    expect((granted[0] as Extract<StreamMessage, { type: "meta" }>).tokens).toContain("claim:staff|*");
    expect(granted.some((message) => message.type === "rows" && message.model === "team" && message.rows.length === 2)).toBe(true);
    staff = false;
    const plain = await lines(await handler(new Request("http://app/api/sync/bootstrap", { headers: { ...clientHeaders({ schema: engine.schema.id, clientId: "test-client" }) } })));
    expect(plain[0]).toMatchObject({ type: "meta", claims: {} });
    expect((plain[0] as Extract<StreamMessage, { type: "meta" }>).tokens).not.toContain("claim:staff|*");
  });

  it("losing one evicts the rows only it granted and tells onAccessRemoved which tokens, without row data", async () => {
    const removed: AccessRemovedEvent[] = [];
    const engine = await work({ onAccessRemoved: (event) => void removed.push(event) });
    const client = await connectClient(engine, { viewer: ids.ann, schema: workSchema, claims: [staffClaim(true)] });
    expect(client.db.team.count).toBe(2);
    await client.setSession({ claims: [] });
    await until(() => client.db.team.count === 1);
    expect(client.db.project.get(ids.projectB)).toBeUndefined();
    expect(client.db.$view.replica.tables.task!.rows.has(ids.taskB)).toBe(false);
    expect(client.db.project.get(ids.projectA)?.name).toBe("Site");
    expect(removed).toHaveLength(1);
    expect(Object.keys(removed[0]!).sort()).toEqual(["reason", "session", "tokens"]);
    expect(removed[0]).toMatchObject({ tokens: ["claim:staff|*"], reason: "claim", session: { viewer: ids.ann, claims: {} } });

    // Granted again: the rows come back with their cascade.
    await client.setSession({ claims: [staffClaim(true)] });
    await until(() => client.db.team.count === 2);
    expect(client.db.project.get(ids.projectB)!.tasks.status).toBe("complete");
    expect(client.db.project.get(ids.projectB)!.tasks.count).toBe(1);
  });
});

describePg("tokens that change", () => {
  it("rows newly visible through a membership arrive with their cascade, live and on pull", async () => {
    const removed: AccessRemovedEvent[] = [];
    const engine = await work({ onAccessRemoved: (event) => void removed.push(event) });
    const session = createSession(ids.ann);
    let meta: Extract<StreamMessage, { type: "meta" }> | undefined;
    for await (const message of engine.bootstrap(session)) if (message.type === "meta") meta = message;

    const client = await connectClient(engine, { viewer: ids.ann, schema: workSchema });
    const annInB = generateId();
    await engine.systemWrite([{ type: "create", model: "membership", id: annInB, data: { id: annInB, teamId: ids.teamB, userId: ids.ann } }]);
    await engine.idle();
    await until(() => client.db.project.get(ids.secretB) !== undefined);
    expect(client.db.project.get(ids.secretB)!.tasks.status).toBe("complete");
    expect(client.db.project.get(ids.secretB)!.tasks.all.map((row) => row.title)).toEqual(["S1"]);

    const pulled: StreamMessage[] = [];
    for await (const message of engine.pull({ session, clientId: "puller", since: meta!.syncId, knownTokens: meta!.tokens ?? [], planHash: meta!.planHash })) pulled.push(message);
    // A pulling client learns the token; it asks for the rows the token grants (a token revalidation).
    const gained = pulled.flatMap((message) => (message.type === "actions" ? message.actions : [])).find((action) => action.type === "tokens" && action.add.length);
    expect(gained).toBeDefined();
    const granted = await engine.revalidate(session, { items: [{ token: (gained as Extract<SyncAction, { type: "tokens" }>).add[0]!, models: ["team", "membership", "project", "task"] }] });
    const answer = granted.items[0]!;
    expect("actions" in answer && answer.actions.some((action) => action.type === "upsert" && action.id === ids.secretTask)).toBe(true);

    await engine.systemWrite([{ type: "delete", model: "membership", id: annInB }]);
    await engine.idle();
    await until(() => client.db.project.get(ids.secretB) === undefined);
    await until(() => removed.length > 0);
    expect(removed[0]).toMatchObject({ reason: "rules", session: { viewer: ids.ann } });
    expect(removed[0]!.tokens.length).toBeGreaterThan(0);
  });

  it("server queries and lazy loads answered under the old tokens revalidate", async () => {
    const engine = await work();
    const client = await connectClient(engine, { viewer: ids.ann, schema: workSchema });
    const { db } = client;
    const search = db.note.query({ where: { title: { contains: "o" } }, limit: 5 });
    await search.preload();
    expect(search.status).toBe("complete");
    expect(search.all.map((row) => row.title)).toEqual(["Ann's todo"]);

    // Granted: the rows the new group brings arrive complete with their cascade; the query is asked again.
    await client.setSession({ claims: [staffClaim(true)] });
    expect(search.status).toBe("partial");
    await until(() => search.status === "complete");
    expect(search.all.map((row) => row.title).sort()).toEqual(["Ann's todo", "Onboarding", "Roadmap"]);
    const tasks = db.project.get(ids.projectA)!.tasks;
    expect(tasks.status).toBe("complete");

    // Removed: the query is asked again; the project's tasks never depended on the claim and stay complete.
    await client.setSession({ claims: [] });
    expect(search.status).toBe("partial");
    expect(tasks.status).toBe("complete");
    await until(() => search.status === "complete");
    expect(search.all.map((row) => row.title)).toEqual(["Ann's todo"]);
    expect(tasks.count).toBe(2);
  });
});

describePg("read-only sessions", () => {
  it("a readOnly route bootstraps, pulls, loads and queries, and refuses every write without applying it", async () => {
    const rejected: WriteRejectedEvent[] = [];
    const engine = await work({ onWriteRejected: (event) => void rejected.push(event) });
    const handler = createFetchHandler(engine, { session: () => ({ viewer: ids.ann, claims: [staffClaim(true)] }), readOnly: true });
    const post = (path: string, body: object) => {
      return handler(new Request(`http://app/api/sync/${path}`, { method: "POST", headers: { "content-type": "application/json", ...clientHeaders({ schema: engine.schema.id, clientId: "test-client" }) }, body: JSON.stringify(body) }));
    };
    const bootstrap = await lines(await handler(new Request("http://app/api/sync/bootstrap", { headers: { ...clientHeaders({ schema: engine.schema.id, clientId: "test-client" }) } })));
    expect(bootstrap[0]).toMatchObject({ type: "meta", readOnly: true, claims: { staff: true } });

    const transaction = update("project", ids.projectA, { name: "Pulled" });
    const pulled = await lines(await post("pull", { sinceSyncId: "0", knownTokens: [], transactions: [transaction] }));
    expect(pulled.at(-1)).toMatchObject({ type: "end", confirmed: [], rejected: [{ clientTransactionId: transaction.clientTransactionId, code: "ReadOnly" }] });

    const partial = (await (await post("partial", { loads: [{ model: "task", field: "projectId", key: ids.projectB }] })).json()) as { actions: unknown[] };
    // The task, and the project and team it can't be read without.
    expect(partial.actions).toHaveLength(3);
    const query = (await (await post("query", { model: "note", where: [{ field: "title", op: "contains", value: "o" }], orderBy: null, limit: 5, after: null })).json()) as { ids: string[] };
    expect(query.ids).toHaveLength(3);

    const stored = await engine.pool.query(`SELECT name FROM m_project WHERE id = $1`, [ids.projectA]);
    expect(stored.rows[0].name).toBe("Site");
    expect(rejected.map((event) => event.code)).toEqual(["ReadOnly"]);
    expect(Object.keys(rejected[0]!).sort()).toEqual(["code", "failedBranches", "model", "operation", "session"]);
    expect(rejected[0]).toMatchObject({ model: "project", operation: "update", failedBranches: [], session: { viewer: ids.ann, readOnly: true } });
  });

  it("session() can make one session read-only; onWriteRejected reports refused writes without their data", async () => {
    const rejected: WriteRejectedEvent[] = [];
    const engine = await work({ onWriteRejected: (event) => void rejected.push(event) });
    const handler = createFetchHandler(engine, {
      session: (request) => {
        const viewer = request.headers.get("x-viewer");
        return viewer ? { viewer, readOnly: request.headers.get("x-suspended") === "yes" } : null;
      },
    });
    const push = async (viewer: string, suspended: boolean, transaction: WireTransaction) => {
      const headers = { "content-type": "application/json", ...clientHeaders({ schema: engine.schema.id, clientId: "test-client" }), "x-viewer": viewer, "x-suspended": suspended ? "yes" : "no" };
      const response = await handler(new Request("http://app/api/sync/pull", { method: "POST", headers, body: JSON.stringify({ sinceSyncId: "0", knownTokens: [], transactions: [transaction] }) }));
      const end = (await lines(response)).at(-1);
      if (end?.type !== "end") throw new Error("the pull didn't end");
      const rejection = end.rejected?.[0];
      return rejection ? { status: "rejected", rejection } : { status: end.confirmed?.length ? "ok" : "pending" };
    };
    expect(await push(ids.ann, true, update("project", ids.projectA, { name: "Suspended" }))).toMatchObject({ status: "rejected", rejection: { code: "ReadOnly" } });
    expect(await push(ids.ann, false, update("project", ids.projectA, { name: "Renamed" }))).toMatchObject({ status: "ok" });
    // Bob can't read the project: refused as if it didn't exist.
    expect(await push(ids.bob, false, update("project", ids.projectA, { name: "Not Bob's" }))).toMatchObject({ status: "rejected", rejection: { code: "NotFound" } });
    expect(rejected.map((event) => [event.code, event.model, event.operation])).toEqual([
      ["ReadOnly", "project", "update"],
      ["NotFound", "project", "update"],
    ]);
    for (const event of rejected) expect(JSON.stringify(event)).not.toContain("Not Bob's");
  });

  it("the client refuses writes locally when the server reports a read-only session", async () => {
    const engine = await work();
    const client = await connectClient(engine, { viewer: ids.ann, schema: workSchema, readOnly: true });
    expect(client.db.$session.readOnly).toBe(true);
    const row = client.db.project.get(ids.projectA)!;
    expect(() => row.update({ name: "Local" })).toThrow(ReadOnlyError);
    expect(() => client.db.task.create({ projectId: ids.projectA, title: "New" })).toThrow(ReadOnlyError);
    expect(row.name).toBe("Site");
    expect(client.db.$pendingCount).toBe(0);
  });
});

describePg("live sessions", () => {
  const listen = async (options: SyncServerOptions) => {
    const sync = createSyncServer(engineFor!, options);
    const server: Server = createServer();
    sync.attach(server);
    await new Promise<void>((resolve) => server.listen(0, resolve));
    cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
    cleanups.push(() => sync.close());
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/sync`;
  };
  let engineFor: SyncEngine | null = null;
  const secret = "a-sync-token-secret-of-at-least-32-characters";

  it("a live server configured with tokens alone serves the session its tokens carry; renewal checks it again", async () => {
    engineFor = await work();
    let staff = true;
    const app = await listen({
      session: (request) => {
        const viewer = requestToken(request);
        return viewer ? { viewer, claims: [staffClaim(staff)] } : null;
      },
      tokens: { secret, ttlSeconds: 2 },
    });
    const live = await listen({ tokens: { secret, ttlSeconds: 2 } });
    const db = createDatabaseClient({ schema: workSchema, url: app, live: { url: live }, token: () => ids.ann, reconnect: { minDelayMs: 20, maxDelayMs: 100 } });
    cleanups.push(() => db.$close());
    await db.$ready();
    await until(() => db.$status === "online" && db.team.count === 2);
    expect(db.$session.claim(staffClaim)).toBe(true);
    expect(db.$viewerId).toBe(ids.ann);
    const seen: boolean[] = [];
    const stop = db.$effect(() => {
      seen.push(db.$session.claim(staffClaim));
    });
    cleanups.push(stop);

    staff = false;
    await until(() => db.team.count === 1);
    expect(db.$session.claim(staffClaim)).toBe(false);
    expect(db.project.get(ids.projectB)).toBeUndefined();
    expect(seen).toEqual([true, false]);
    expect(db.$status).toBe("online");
  });

  it("a socket authenticated by session() is checked again every token lifetime, and closed when the session ends", async () => {
    engineFor = await work();
    let staff = true;
    let signedIn = true;
    const url = await listen({
      session: (request) => {
        const viewer = requestToken(request);
        return viewer && signedIn ? { viewer, claims: [staffClaim(staff)] } : null;
      },
      tokens: { secret, ttlSeconds: 1 },
    });
    const db = createDatabaseClient({ schema: workSchema, url, live: true, token: () => ids.ann, reconnect: { minDelayMs: 20, maxDelayMs: 100 } });
    cleanups.push(() => db.$close());
    await db.$ready();
    await until(() => db.team.count === 2);
    staff = false;
    await until(() => db.team.count === 1);
    expect(db.$session.claim(staffClaim)).toBe(false);
    await db.$close();

    const socket = new NodeWebSocket(`${url.replace("http", "ws")}/live?token=${ids.ann}`);
    const messages: { type: string; code?: string }[] = [];
    socket.on("message", (data) => void messages.push(JSON.parse(String(data))));
    await new Promise((resolve) => socket.once("open", resolve));
    socket.send(JSON.stringify({ type: "hello", protocol: PROTOCOL_VERSION, schema: workSchema.id, clientId: "raw", sinceSyncId: null, knownTokens: [], planHash: null }));
    await until(() => messages.some((message) => message.type === "hello"));
    signedIn = false;
    const closed = await new Promise<number>((resolve) => socket.once("close", (code) => resolve(code)));
    expect(closed).toBe(4401);
    expect(messages.at(-1)).toMatchObject({ type: "error", code: "Unauthorized" });
  });

  it("a read-only session reaches the client over the socket", async () => {
    engineFor = await work();
    const url = await listen({ session: (request) => ({ viewer: requestToken(request)!, readOnly: true }) });
    const db = createDatabaseClient({ schema: workSchema, url, live: true, token: () => ids.ann, reconnect: { minDelayMs: 20, maxDelayMs: 100 } });
    cleanups.push(() => db.$close());
    await db.$ready();
    await until(() => db.$session.readOnly);
    expect(() => db.project.get(ids.projectA)!.update({ name: "Nope" })).toThrow(ReadOnlyError);
    expect(db.project.get(ids.projectA)!.name).toBe("Site");
  });
});
