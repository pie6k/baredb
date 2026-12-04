import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { WebSocket as NodeWebSocket } from "ws";
import { afterEach, expect, it } from "vitest";
import { clientHeaders, CLOSE_CODES, PROTOCOL_VERSION } from "@clientdb/core";
import { createSchema, generateId, model, t } from "@clientdb/schema";
import { createSyncServer, defineModelRules, definePermissions, requestToken, type SyncEngine } from "@clientdb/server";
import { describePg, freshEngine } from "./pg";

const schema = createSchema({ user: model({ name: t.string() }, { load: "eager" }), tag: model({ name: t.string() }, { load: "lazy" }) });
const permissions = definePermissions(schema, [
  defineModelRules(schema, "user", { read: (row, { viewer }) => row.id.is(viewer.id) }),
  defineModelRules(schema, "tag", { read: (_row, { authenticated }) => authenticated, query: { fields: { name: ["is"] }, maxLimit: 10 } }),
]);

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const BODY_LIMIT = 64 * 1024;

async function serve() {
  const env = await freshEngine(schema, permissions);
  cleanups.push(env.close);
  const engine = env.engine as SyncEngine<typeof schema>;
  const alice = generateId();
  const tag = generateId();
  await engine.systemWrite([
    { type: "create", model: "user", id: alice, data: { id: alice, name: "Alice" } },
    { type: "create", model: "tag", id: tag, data: { name: "Invoices" } },
  ]);
  const sync = createSyncServer(engine, {
    session: (request) => (requestToken(request) === "alice" ? { viewer: alice, forceSync: true } : null),
    bodyLimit: BODY_LIMIT,
  });
  const server = createServer();
  sync.attach(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
  cleanups.push(() => sync.close());
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/sync`;
  const headers = (extra: Record<string, string> = {}): Record<string, string> => ({ authorization: "Bearer alice", "content-type": "application/json", ...clientHeaders({ schema: schema.id, clientId: "client-1" }), ...extra });
  const post = (path: string, body: unknown, init: Record<string, string> = headers()) => fetch(`${url}/${path}`, { method: "POST", headers: init, body: JSON.stringify(body) });
  const lines = async (response: Response) => (await response.text()).trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
  return { engine, url, alice, tag, headers, post, lines };
}

/** Opens `/live`, sends `hello`, and collects messages until the server closes the socket (or `until` holds). */
async function socket(url: string, messages: unknown[], options: { authorization?: string; until?: (message: Record<string, unknown>) => boolean } = {}) {
  const ws = new NodeWebSocket(`${url.replace("http", "ws")}/live`, { headers: { authorization: options.authorization ?? "Bearer alice" } });
  const received: Record<string, unknown>[] = [];
  const done = new Promise<{ code: number | null; received: Record<string, unknown>[] }>((resolve) => {
    ws.on("message", (data) => {
      const message = JSON.parse(String(data)) as Record<string, unknown>;
      received.push(message);
      if (options.until?.(message)) {
        resolve({ code: null, received });
        ws.close();
      }
    });
    ws.on("close", (code) => resolve({ code, received }));
  });
  await new Promise((resolve) => ws.once("open", resolve));
  for (const message of messages) ws.send(typeof message === "string" ? message : JSON.stringify(message));
  return done;
}

const hello = (extra: Record<string, unknown> = {}) => ({ type: "hello", protocol: PROTOCOL_VERSION, schema: schema.id, clientId: "client-1", sinceSyncId: null, knownTokens: [], planHash: null, ...extra });

describePg("protocol v4 requests", () => {
  it("names the client in headers: ClientDB-Protocol on every request, ClientDB-Schema and ClientDB-Client-Id on every sync request", async () => {
    const { url, headers, post } = await serve();
    const { "clientdb-protocol": _, ...withoutProtocol } = headers();
    const unnamed = await fetch(`${url}/bootstrap`, { headers: withoutProtocol });
    expect(unnamed.status).toBe(409);
    expect(await unnamed.json()).toEqual({ type: "error", code: "ProtocolMismatch", message: expect.stringContaining("names none") });
    const older = await fetch(`${url}/bootstrap`, { headers: headers({ "clientdb-protocol": "3" }) });
    expect(older.status).toBe(409);
    expect(await older.json()).toMatchObject({ type: "error", code: "ProtocolMismatch", message: expect.stringContaining("speaks 3") });
    // The schema registration names only the protocol.
    expect((await post("schema", { models: schema.manifest }, { authorization: "Bearer alice", "content-type": "application/json", "clientdb-protocol": String(PROTOCOL_VERSION) })).status).toBe(200);

    const { "clientdb-schema": __, ...withoutSchema } = headers();
    const noSchema = await fetch(`${url}/bootstrap`, { headers: withoutSchema });
    expect(noSchema.status).toBe(400);
    expect(await noSchema.json()).toMatchObject({ type: "error", code: "BadRequest", message: expect.stringContaining("ClientDB-Schema") });
    const { "clientdb-client-id": ___, ...withoutClient } = headers();
    for (const response of [await fetch(`${url}/bootstrap`, { headers: withoutClient }), await post("pull", { sinceSyncId: "0", knownTokens: [] }, withoutClient)]) {
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ type: "error", code: "BadRequest", message: expect.stringContaining("ClientDB-Client-Id") });
    }
    // The old body fields are gone: a pull names its position as sinceSyncId.
    const oldPull = await post("pull", { protocol: PROTOCOL_VERSION, clientId: "client-1", since: "0", knownTokens: [] });
    expect(oldPull.status).toBe(400);
    expect(await oldPull.json()).toMatchObject({ type: "error", code: "BadRequest", message: "sinceSyncId is required" });
  });

  it("answers every refusal with one error shape and its status; POST /push and GET /partial are gone", async () => {
    const { url, headers, post } = await serve();
    for (const [method, path] of [["POST", "push"], ["GET", "partial"], ["GET", "pull"], ["POST", "bootstrap"], ["GET", "nothing"], ["GET", "token"]] as const) {
      const response = await fetch(`${url}/${path}`, { method, headers: headers(), ...(method === "POST" ? { body: "{}" } : {}) });
      expect(response.status, `${method} ${path}`).toBe(404);
      expect(await response.json()).toEqual({ type: "error", code: "NotFound", message: `no ${method} …/${path} endpoint` });
    }
    const signedOut = await fetch(`${url}/bootstrap`, { headers: headers({ authorization: "Bearer nobody" }) });
    expect(signedOut.status).toBe(401);
    expect(await signedOut.json()).toEqual({ type: "error", code: "Unauthorized", message: "no signed-in session" });
    const unknownSchema = await fetch(`${url}/bootstrap`, { headers: headers({ "clientdb-schema": "0".repeat(32) }) });
    expect(unknownSchema.status).toBe(412);
    expect(await unknownSchema.json()).toMatchObject({ type: "error", code: "SchemaUnknown" });
    const notJson = await fetch(`${url}/partial`, { method: "POST", headers: headers({ "content-type": "text/plain" }), body: "{}" });
    expect(notJson.status).toBe(415);
    expect(await notJson.json()).toMatchObject({ type: "error", code: "BadRequest" });
    const tooBig = await post("partial", { loads: [], padding: "x".repeat(BODY_LIMIT) });
    expect(tooBig.status).toBe(413);
    expect(await tooBig.json()).toMatchObject({ type: "error", code: "BadRequest" });
    const forbidden = await post("query", { model: "user", where: [], orderBy: null, limit: 5, after: null });
    expect(forbidden.status).toBe(403);
    expect(await forbidden.json()).toMatchObject({ type: "error", code: "Forbidden" });
    const invalid = await post("query", { model: "tag", where: [], orderBy: null, limit: 11, after: null });
    expect(invalid.status).toBe(400);
    expect(await invalid.json()).toMatchObject({ type: "error", code: "BadRequest" });
    const badLoad = await fetch(`${url}/bootstrap?load=everything`, { headers: headers() });
    expect(badLoad.status).toBe(400);
    expect(await badLoad.json()).toMatchObject({ type: "error", code: "BadRequest" });
  });

  it("tells clients its limits in meta and refuses requests over them", async () => {
    const { url, headers, post, lines } = await serve();
    const [meta] = await lines(await fetch(`${url}/bootstrap`, { headers: headers() }));
    expect(meta).toMatchObject({ type: "meta", limits: { loads: 1000, forceSyncIds: 100, bodyBytes: BODY_LIMIT } });
    expect(meta).not.toHaveProperty("protocol");
    const loads = Array.from({ length: 1001 }, () => ({ model: "tag", field: null, key: null }));
    const overLoads = await post("partial", { loads });
    expect(overLoads.status).toBe(400);
    expect(await overLoads.json()).toMatchObject({ type: "error", code: "BadRequest", message: expect.stringContaining("1000") });
    const overIds = await post("force-sync", { model: "tag", ids: Array.from({ length: 101 }, () => generateId()) });
    expect(overIds.status).toBe(400);
    expect(await overIds.json()).toMatchObject({ type: "error", code: "BadRequest" });
  });

  it("sends the access plan with every read answer unless ClientDB-Plan-Hash names it", async () => {
    const { url, tag, headers, post, lines } = await serve();
    const [meta] = await lines(await fetch(`${url}/bootstrap`, { headers: headers() }));
    const plan = meta!.plan as { hash: string };
    expect(plan.hash).toBe(meta!.planHash);
    const [known] = await lines(await fetch(`${url}/bootstrap`, { headers: headers({ "clientdb-plan-hash": plan.hash }) }));
    expect(known).not.toHaveProperty("plan");
    const [stale] = await lines(await fetch(`${url}/bootstrap`, { headers: headers({ "clientdb-plan-hash": "old" }) }));
    expect(stale!.plan).toEqual(plan);

    const requests: [string, unknown][] = [
      ["partial", { loads: [{ model: "tag", field: null, key: null }] }],
      ["query", { model: "tag", where: [], orderBy: null, limit: 5, after: null }],
      ["revalidate", { items: [{ ids: { model: "tag", ids: [tag] } }] }],
      ["force-sync", { model: "tag", ids: [tag] }],
    ];
    for (const [path, body] of requests) {
      const answer = (await (await post(path, body)).json()) as { plan?: unknown; planHash: string };
      expect(answer.plan, path).toEqual(plan);
      expect(answer.planHash, path).toBe(plan.hash);
      expect(await (await post(path, body, headers({ "clientdb-plan-hash": plan.hash }))).json(), path).not.toHaveProperty("plan");
    }
  });

  it("answers WebSocket upgrades it refuses with the same error body", async () => {
    const { url } = await serve();
    const ws = new NodeWebSocket(`${url.replace("http", "ws")}/live`, { headers: { authorization: "Bearer nobody" } });
    const refusal = await new Promise<{ status: number; body: string }>((resolve) => {
      ws.on("unexpected-response", (_request, response) => {
        let body = "";
        response.on("data", (chunk: Buffer) => (body += chunk));
        response.on("end", () => resolve({ status: response.statusCode ?? 0, body }));
      });
    });
    expect(refusal.status).toBe(401);
    expect(JSON.parse(refusal.body)).toEqual({ type: "error", code: "Unauthorized", message: "no signed-in session" });
  });
});

describePg("protocol v4 WebSocket", () => {
  it("answers hello with the server's state and limits", async () => {
    const { url, alice } = await serve();
    const { received } = await socket(url, [hello()], { until: (message) => message.type === "hello" });
    expect(received[0]).toEqual({
      type: "hello",
      schema: schema.id,
      compatibility: "current",
      viewer: { model: "user", id: alice },
      claims: {},
      readOnly: false,
      limits: { loads: 1000, forceSyncIds: 100, bodyBytes: BODY_LIMIT },
    });
  });

  it("closes with 4000 + the HTTP status of the error it sent; a message type it doesn't know is a protocol mismatch", async () => {
    const { url } = await serve();
    const older = await socket(url, [hello({ protocol: 3 })]);
    expect(older.code).toBe(CLOSE_CODES.protocolMismatch);
    expect(older.received).toEqual([{ type: "error", code: "ProtocolMismatch", message: expect.stringContaining("reload the app") }]);
    const oldTags = await socket(url, [{ t: "hello", protocol: PROTOCOL_VERSION, schema: schema.id, clientId: "c", since: null }]);
    expect(oldTags.code).toBe(4409);
    expect(oldTags.received[0]).toMatchObject({ type: "error", code: "ProtocolMismatch" });
    const future = await socket(url, [hello(), { type: "subscribe", to: "everything" }]);
    expect(future.code).toBe(4409);
    expect(future.received.at(-1)).toMatchObject({ type: "error", code: "ProtocolMismatch", message: expect.stringContaining('"subscribe"') });
    const noClient = await socket(url, [hello({ clientId: undefined })]);
    expect(noClient.code).toBe(4409);
    const unknownSchema = await socket(url, [hello({ schema: "0".repeat(32) })]);
    expect(unknownSchema.code).toBe(CLOSE_CODES.schemaUnknown);
    expect(unknownSchema.received).toEqual([expect.objectContaining({ type: "error", code: "SchemaUnknown" })]);
  });

  it("answers a malformed message with BadRequest and keeps the socket", async () => {
    const { url } = await serve();
    const { code, received } = await socket(url, [hello(), "{not json", { type: "sync" }, { type: "sync", id: "s1" }], { until: (message) => message.type === "synced" });
    expect(code).toBeNull();
    expect(received.filter((message) => message.type === "error")).toEqual([
      { type: "error", code: "BadRequest", message: "invalid JSON" },
      { type: "error", code: "BadRequest", message: "sync needs an id" },
    ]);
  });

  it("closes with 4205 after reset or revalidate", async () => {
    const { url } = await serve();
    const { code, received } = await socket(url, [hello({ sinceSyncId: "999999-never" })]);
    expect(code).toBe(CLOSE_CODES.startOver);
    expect(received.at(-1)).toMatchObject({ type: "reset" });
  });
});
