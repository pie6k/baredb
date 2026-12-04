import { afterEach, expect, it } from "vitest";
import { createDatabaseClient, NotAllowedError } from "@clientdb/client";
import { PROTOCOL_VERSION, type AccessPlan, type Limits, type LoadKey, type LoadResult, type StreamMessage, type SyncAction } from "@clientdb/core";
import { issuesSchema } from "@clientdb/fixtures";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

const url = "https://sync.example.com/api/sync";
const everyone = { read: [{ atoms: [{ type: "public" as const }] }], fields: {} };
const plan: AccessPlan = { hash: "p1", models: Object.fromEntries(Object.keys(issuesSchema.meta).map((name) => [name, everyone])) };
const issueRow = (id: string) => [id, "t1", `Issue ${id}`, false, null, 1, null, null];

interface Recorded {
  readonly path: string;
  readonly headers: Headers;
  readonly body: Record<string, unknown> | null;
}

/** A server for Alice that records every request; `state` changes what it answers. */
function fakeServer() {
  const state = {
    limits: { loads: 1000, forceSyncIds: 100, bodyBytes: 16_777_216 } as Limits,
    pullActions: [] as unknown[],
    pullLines: [] as unknown[],
    issues: ["i1"],
    partialStatus: 200,
    partialBody: null as unknown,
  };
  const requests: Recorded[] = [];
  const answer = (headers: Headers) => (headers.get("clientdb-plan-hash") === plan.hash ? {} : { plan });
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const path = new URL(String(input)).pathname.replace("/api/sync", "");
    const headers = new Headers(init?.headers);
    const body = typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : null;
    requests.push({ path, headers, body });
    if (path === "/partial") {
      if (state.partialStatus !== 200) return Response.json(state.partialBody, { status: state.partialStatus });
      const loads = (body!.loads as LoadKey[]).map((load) => ({ ...load }));
      return Response.json({ actions: [], covered: loads, stamp: 1, tokens: ["public|*"], planHash: plan.hash, ...answer(headers) } satisfies LoadResult);
    }
    if (path === "/revalidate") return Response.json({ stamp: 2, syncId: "2", tokens: ["public|*"], planHash: plan.hash, items: (body!.items as unknown[]).map(() => ({ same: true })), ...answer(headers) });
    if (path === "/force-sync") return Response.json({ actions: [], covered: [], stamp: 1, tokens: ["public|*"], planHash: plan.hash, missing: body!.ids, ...answer(headers) });
    const meta: StreamMessage = { type: "meta", syncId: "1", tokens: ["public|*"], planHash: plan.hash, ...answer(headers), schema: issuesSchema.id, compatibility: "current", viewer: { model: "user", id: "alice" }, claims: {}, readOnly: false, limits: state.limits };
    const lines: unknown[] =
      path === "/bootstrap"
        ? [meta, { type: "rows", model: "team", rows: [["t1", "Team", 1]] }, { type: "rows", model: "issue", rows: state.issues.map((id) => [...issueRow(id), 1]) }, { type: "end", syncId: "1" }]
        : [meta, ...state.pullLines.splice(0), { type: "actions", actions: state.pullActions.splice(0) }, { type: "end", syncId: "2", confirmed: [], rejected: [] }];
    return new Response(lines.map((line) => `${JSON.stringify(line)}\n`).join(""), { headers: { "content-type": "application/x-ndjson" } });
  };
  return { state, requests, fetch };
}

function start(server: ReturnType<typeof fakeServer>, extra: Partial<Parameters<typeof createDatabaseClient<typeof issuesSchema>>[0]> = {}) {
  const errors: Error[] = [];
  const db = createDatabaseClient({ schema: issuesSchema, url, fetch: server.fetch, reconnect: { minDelayMs: 5, maxDelayMs: 20 }, onError: (error) => errors.push(error), ...extra });
  cleanups.push(() => db.$close());
  return { db, errors };
}

async function until(condition: () => boolean, timeoutMs = 2000) {
  const begin = Date.now();
  while (!condition()) {
    if (Date.now() - begin > timeoutMs) throw new Error("timed out waiting for condition");
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
}

it("names itself in headers on every request, the plan once it has one, and nothing of it in bodies", async () => {
  const server = fakeServer();
  const { db } = start(server);
  await db.$ready();
  await db.issue.get("i1")!.comments.preload();
  await db.$sync();
  expect(server.requests.map((request) => request.path)).toEqual(["/bootstrap", "/partial", "/pull"]);
  for (const request of server.requests) {
    expect(request.headers.get("clientdb-protocol"), request.path).toBe(String(PROTOCOL_VERSION));
    expect(request.headers.get("clientdb-schema"), request.path).toBe(issuesSchema.id);
    expect(request.headers.get("clientdb-client-id"), request.path).toBe(db.$clientId);
    for (const field of ["protocol", "clientId", "planHash", "since"]) expect(request.body ?? {}, request.path).not.toHaveProperty(field);
  }
  expect(server.requests[0]!.headers.get("clientdb-plan-hash")).toBeNull();
  expect(server.requests[1]!.headers.get("clientdb-plan-hash")).toBe(plan.hash);
  expect(server.requests[2]!.body).toMatchObject({ sinceSyncId: "1", knownTokens: ["public|*"] });
});

it("splits partial loads and force-sync ids by the server's limits", async () => {
  const server = fakeServer();
  server.state.limits = { loads: 2, forceSyncIds: 2, bodyBytes: 16_777_216 };
  server.state.issues = ["i1", "i2", "i3", "i4", "i5"];
  const { db } = start(server);
  await db.$ready();
  await Promise.all(server.state.issues.map((id) => db.issue.get(id)!.comments.preload()));
  const partials = server.requests.filter((request) => request.path === "/partial");
  expect(partials.map((request) => (request.body!.loads as unknown[]).length)).toEqual([2, 2, 1]);

  const outcome = await db.comment.forceSync(["c1", "c2", "c3"]);
  const forced = server.requests.filter((request) => request.path === "/force-sync");
  expect(forced.map((request) => request.body!.ids)).toEqual([["c1", "c2"], ["c3"]]);
  expect(outcome.missing).toEqual(["c1", "c2", "c3"]);
});

it("remembers the plan a load answer carries", async () => {
  const server = fakeServer();
  const { db } = start(server, { load: "lazy" });
  await db.$ready();
  expect(db.$view.replica.plan?.hash).toBe(plan.hash);
  server.requests.length = 0;
  await db.issue.get("i1")?.comments.preload();
  await db.issue.where({ teamId: "t1" }).preload();
  expect(server.requests.every((request) => request.headers.get("clientdb-plan-hash") === plan.hash)).toBe(true);
});

it("drops actions of a type it doesn't know and revalidates what it holds", async () => {
  const server = fakeServer();
  const { db } = start(server);
  await db.$ready();
  server.state.pullActions = [{ type: "upsert", model: "issue", id: "i2", stamp: 2, row: issueRow("i2") } satisfies SyncAction, { type: "teleport", model: "issue", id: "i1" }];
  await db.$sync();
  expect(db.issue.get("i2")?.title).toBe("Issue i2");
  await until(() => server.requests.some((request) => request.path === "/revalidate"));
  expect(db.$status).not.toBe("outdated");
});

it("stops as outdated on a stream message or an error code it doesn't know", async () => {
  for (const line of [{ type: "hologram" }, { type: "error", code: "Teapot", message: "?" }]) {
    const server = fakeServer();
    const { db } = start(server);
    await db.$ready();
    server.state.pullLines = [line];
    await db.$sync().catch(() => {});
    await until(() => db.$status === "outdated");
  }
});

it("stops as outdated on 409 and on an error body with a code it doesn't know", async () => {
  for (const [status, body] of [
    [409, { type: "error", code: "ProtocolMismatch", message: "server speaks protocol 5" }],
    [418, { type: "error", code: "Teapot", message: "?" }],
  ] as const) {
    const server = fakeServer();
    const { db } = start(server, { load: "lazy" });
    await db.$ready();
    server.state.partialStatus = status;
    server.state.partialBody = body;
    await expect(db.issue.where({ teamId: "t1" }).preload()).rejects.toThrow(/Schema mismatch/);
  }
});

/** A WebSocket the test drives: `open()`, `receive()`, and `closeFromServer()`. */
class FakeSocket {
  static sockets: FakeSocket[] = [];
  readyState = 0;
  readonly sent: Record<string, unknown>[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: ((event: { code?: number }) => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(readonly url: string) {
    FakeSocket.sockets.push(this);
    setTimeout(() => this.open(), 0);
  }
  open() {
    this.readyState = 1;
    this.onopen?.();
  }
  send(data: string) {
    this.sent.push(JSON.parse(data) as Record<string, unknown>);
  }
  receive(message: unknown) {
    this.onmessage?.({ data: JSON.stringify(message) });
  }
  closeFromServer(code: number) {
    this.readyState = 3;
    this.onclose?.({ code });
  }
  close() {
    this.closeFromServer(1005);
  }
}

const hello = { type: "hello", schema: issuesSchema.id, compatibility: "current", viewer: { model: "user", id: "alice" }, claims: {}, readOnly: false, limits: { loads: 3, forceSyncIds: 4, bodyBytes: 1_000 } };

function startLive() {
  FakeSocket.sockets = [];
  const server = fakeServer();
  const started = start(server, { live: true, WebSocket: FakeSocket as unknown as typeof WebSocket });
  return { ...started, server };
}

it("says hello with the fields its HTTP requests send as headers, and takes the server's limits from its hello", async () => {
  const { db, server } = startLive();
  await db.$ready();
  await until(() => FakeSocket.sockets[0]?.sent.length === 1);
  const socket = FakeSocket.sockets[0]!;
  expect(socket.sent[0]).toMatchObject({ type: "hello", protocol: PROTOCOL_VERSION, schema: issuesSchema.id, clientId: db.$clientId, planHash: plan.hash, sinceSyncId: "1", knownTokens: ["public|*"], clientIds: [] });
  socket.receive(hello);
  server.state.issues = ["i1"];
  await Promise.all(["a", "b", "c", "d"].map((key) => db.comment.where({ issueId: key }).preload()));
  expect(server.requests.filter((request) => request.path === "/partial").map((request) => (request.body!.loads as unknown[]).length)).toEqual([3, 1]);
});

it("decides by the close code: 4409 stops outdated, 4403 stops with NotAllowedError, 4300 and 4205 reconnect", async () => {
  for (const code of [4300, 4205]) {
    const { db } = startLive();
    await db.$ready();
    await until(() => FakeSocket.sockets[0]?.sent.length === 1);
    FakeSocket.sockets[0]!.closeFromServer(code);
    await until(() => FakeSocket.sockets.length === 2);
    expect(db.$status).not.toBe("outdated");
  }

  const mismatch = startLive();
  await mismatch.db.$ready();
  await until(() => FakeSocket.sockets[0]?.sent.length === 1);
  FakeSocket.sockets[0]!.receive({ type: "error", code: "ProtocolMismatch", message: "server speaks protocol 5" });
  FakeSocket.sockets[0]!.closeFromServer(4409);
  expect(mismatch.db.$status).toBe("outdated");
  await new Promise((resolve) => setTimeout(resolve, 40));
  expect(FakeSocket.sockets).toHaveLength(1);

  const refused = startLive();
  await refused.db.$ready();
  await until(() => FakeSocket.sockets[0]?.sent.length === 1);
  FakeSocket.sockets[0]!.receive({ type: "error", code: "NotAllowed", permission: "load", message: "lazy only" });
  FakeSocket.sockets[0]!.closeFromServer(4403);
  expect(refused.errors.at(-1)).toBeInstanceOf(NotAllowedError);
  expect(refused.errors.at(-1)).toMatchObject({ permission: "load", message: "lazy only" });
  await new Promise((resolve) => setTimeout(resolve, 40));
  expect(FakeSocket.sockets).toHaveLength(1);
});

it("stops as outdated on a socket message it doesn't know", async () => {
  const { db } = startLive();
  await db.$ready();
  await until(() => FakeSocket.sockets[0]?.sent.length === 1);
  FakeSocket.sockets[0]!.receive({ type: "telepathy" });
  expect(db.$status).toBe("outdated");
});
