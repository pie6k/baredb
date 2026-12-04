import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { WebSocket as NodeWebSocket } from "ws";
import { afterEach, describe, expect, it } from "vitest";
import { PROTOCOL_VERSION, schemaCompatibility, clientHeaders } from "@clientdb/core";
import { createDatabaseClient } from "@clientdb/client";
import { createSchema, generateId, model, schemaIdOf, t } from "@clientdb/schema";
import { compilePlan, createSyncServer, defineModelRules, definePermissions, type SyncEngine } from "@clientdb/server";
import { describePg, freshEngine } from "./pg";

const user = model({ name: t.string() }, { load: "eager" });
const tag = model({ name: t.string() }, { load: "eager" });
const comment = model({ body: t.string() }, { load: "eager" });
/** The server's release: it added comments. */
const serverSchema = createSchema({ user, tag, comment });
/** The previous release: the same users and tags, no comments. */
const olderSchema = createSchema({ user: model({ name: t.string() }, { load: "eager" }), tag: model({ name: t.string() }, { load: "eager" }) });
/** A release whose tags differ from the server's. */
const otherTagSchema = createSchema({ user: model({ name: t.string() }, { load: "eager" }), tag: model({ name: t.string(), color: t.string().nullable() }, { load: "eager" }) });

const permissions = definePermissions(serverSchema, [
  defineModelRules(serverSchema, "user", { read: (row, { viewer }) => row.id.is(viewer.id) }),
  defineModelRules(serverSchema, "tag", { read: (_row, { authenticated }) => authenticated, create: { when: (_row, { authenticated }) => authenticated } }),
  defineModelRules(serverSchema, "comment", { read: (_row, { authenticated }) => authenticated }),
]);

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

describe("schema ids", () => {
  it("are the ids of spec/hashes.json, whatever order the manifest lists its models in", () => {
    const vectors = (JSON.parse(readFileSync(new URL("../../../spec/hashes.json", import.meta.url), "utf8")) as { schemaIds: { name: string; manifest: Record<string, string>; id: string }[] }).schemaIds;
    expect(vectors.length).toBeGreaterThan(4);
    for (const vector of vectors) expect(schemaIdOf(vector.manifest), vector.name).toBe(vector.id);
    expect(schemaIdOf({ b: "2", a: "1" })).toBe(schemaIdOf({ a: "1", b: "2" }));
    expect(serverSchema.id).toBe(schemaIdOf(serverSchema.manifest));
    expect(serverSchema.id).toMatch(/^[0-9a-f]{32}$/);
  });

  it("tell a server that only added models from one that changed a model the client uses", () => {
    const plan = compilePlan(serverSchema, permissions).plan;
    expect(schemaCompatibility(serverSchema.manifest, serverSchema.manifest, plan)).toBe("current");
    expect(schemaCompatibility(olderSchema.manifest, serverSchema.manifest, plan)).toBe("updateAvailable");
    expect(schemaCompatibility(otherTagSchema.manifest, serverSchema.manifest, plan)).toBe("reloadRequired");
  });
});

describePg("clients older than the server", () => {
  async function serve() {
    const env = await freshEngine(serverSchema, permissions);
    cleanups.push(env.close);
    const engine = env.engine as SyncEngine<typeof serverSchema>;
    const alice = generateId();
    await engine.systemWrite([
      { type: "create", model: "user", id: alice, data: { id: alice, name: "Alice" } },
      { type: "create", model: "tag", id: generateId(), data: { name: "Invoices" } },
      { type: "create", model: "comment", id: generateId(), data: { body: "Hello" } },
    ]);
    const sync = createSyncServer(engine, { session: () => ({ viewer: alice }), start: false });
    const server = createServer();
    sync.attach(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
    cleanups.push(() => sync.close());
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/sync`;
    const bodies: string[] = [];
    const requests: { url: string; schema: string | null; status: number }[] = [];
    const fetchRecording: typeof fetch = async (input, init) => {
      const response = await fetch(input, init);
      requests.push({ url: String(input), schema: new Headers(init?.headers).get("clientdb-schema"), status: response.status });
      bodies.push(await response.clone().text());
      return response;
    };
    return { env, engine, url, bodies, requests, fetchRecording };
  }

  it("keeps syncing a client whose models are all unchanged, sends it no rows of models it doesn't know, and flags the update", async () => {
    const { engine, url, bodies, requests, fetchRecording } = await serve();
    const db = createDatabaseClient({ schema: olderSchema, url, fetch: fetchRecording });
    cleanups.push(() => db.$close());
    await db.$ready();
    await db.$sync();
    expect(db.$version).toBe("updateAvailable");
    expect(db.$status).not.toBe("outdated");
    expect(db.tag.all.map((row) => row.name)).toEqual(["Invoices"]);
    // The new model's rows never reach it: not in the first download, not in pulls.
    await engine.systemWrite([{ type: "create", model: "comment", id: generateId(), data: { body: "Again" } }]);
    await engine.systemWrite([{ type: "create", model: "tag", id: generateId(), data: { name: "Receipts" } }]);
    await db.$sync();
    expect(db.tag.all.map((row) => row.name).sort()).toEqual(["Invoices", "Receipts"]);
    expect(bodies.join("\n")).not.toContain("Hello");
    expect(bodies.join("\n")).not.toContain("Again");
    // It can still write what it knows.
    db.tag.create({ name: "Mine" });
    await db.$sync();
    expect((await engine.pool.query(`SELECT count(*)::int AS count FROM m_tag WHERE name = 'Mine'`)).rows[0].count).toBe(1);
    // One id in a header on every request, never the models in the URL; the server didn't know it, so it was registered once.
    expect(requests.every((request) => request.url.endsWith("/schema") || request.schema === olderSchema.id)).toBe(true);
    expect(requests.every((request) => request.url.length < 200)).toBe(true);
    expect(requests.filter((request) => request.status === 412)).toHaveLength(1);
    expect(requests.filter((request) => request.url.endsWith("/schema"))).toHaveLength(1);
  });

  it("records each release's manifest, and resolves registered ids in every process, never trusting a client's id", async () => {
    const { env, engine, url } = await serve();
    const stored = async () => Object.fromEntries((await engine.pool.query(`SELECT id, models FROM clientdb.schemas`)).rows.map((row) => [row.id, row.models]));
    expect(await stored()).toEqual({ [serverSchema.id]: serverSchema.manifest });
    const post = (path: string, body: unknown, schema?: string) =>
      fetch(`${url}/${path}`, { method: "POST", headers: { "content-type": "application/json", "clientdb-protocol": String(PROTOCOL_VERSION), ...(schema ? clientHeaders({ schema, clientId: "test-client" }) : {}) }, body: JSON.stringify(body) });
    // The id is the server's to compute: a client names only the models.
    const registered = await post("schema", { models: olderSchema.manifest, id: serverSchema.id });
    expect(await registered.json()).toEqual({ schema: olderSchema.id });
    expect(await stored()).toEqual({ [serverSchema.id]: serverSchema.manifest, [olderSchema.id]: olderSchema.manifest });
    expect((await post("schema", { models: ["tag"] })).status).toBe(400);
    expect((await post("schema", { models: { tag: 42 } })).status).toBe(400);
    // Another process of the same release resolves it from the database.
    const other = env.another(permissions);
    cleanups.push(() => other.close());
    expect(await other.resolveSchema(olderSchema.id)).toEqual(olderSchema.manifest);
    expect(await other.resolveSchema("0".repeat(32))).toBeNull();
    // A request without the header speaks an older protocol.
    const old = await fetch(`${url}/bootstrap`);
    expect(old.status).toBe(409);
    expect(await old.json()).toMatchObject({ type: "error", code: "ProtocolMismatch" });
  });

  it("refuses writes to a model the client's schema doesn't share with the server (SchemaOutdated), before any rule", async () => {
    const { engine, url } = await serve();
    await fetch(`${url}/schema`, { method: "POST", headers: { "content-type": "application/json", "clientdb-protocol": String(PROTOCOL_VERSION) }, body: JSON.stringify({ models: otherTagSchema.manifest }) });
    const push = async (model: string, data: Record<string, unknown>) => {
      const response = await fetch(`${url}/pull`, {
        method: "POST",
        headers: { "content-type": "application/json", ...clientHeaders({ schema: otherTagSchema.id, clientId: "old" }) },
        body: JSON.stringify({ sinceSyncId: "0", knownTokens: [], transactions: [{ clientId: "old", clientTransactionId: generateId(), operations: [{ type: "update", model, id: (await engine.pool.query(`SELECT id FROM m_${model} LIMIT 1`)).rows[0].id, data }] }] }),
      });
      const end = JSON.parse((await response.text()).trim().split("\n").at(-1)!) as { rejected: { code: string }[] };
      return end.rejected[0] ? { status: "rejected", rejection: end.rejected[0] } : { status: "ok" };
    };
    expect(await push("tag", { name: "Renamed" })).toMatchObject({ status: "rejected", rejection: { code: "SchemaOutdated" } });
    // A model both share passes the schema check; the rules decide (users have no update rule).
    expect(await push("user", { name: "Alice B." })).toMatchObject({ status: "rejected", rejection: { code: "Forbidden" } });
  });

  it("answers a socket whose schema it doesn't know with SchemaUnknown and close code 4412; the client registers and reconnects", async () => {
    const { url } = await serve();
    const socket = new NodeWebSocket(`${url.replace("http", "ws")}/live`);
    const messages: { type: string; code?: string }[] = [];
    socket.on("message", (data) => void messages.push(JSON.parse(String(data))));
    await new Promise((resolve) => socket.once("open", resolve));
    socket.send(JSON.stringify({ type: "hello", protocol: PROTOCOL_VERSION, schema: olderSchema.id, clientId: "raw", sinceSyncId: null, knownTokens: [], planHash: null }));
    expect(await new Promise<number>((resolve) => socket.once("close", (code) => resolve(code)))).toBe(4412);
    expect(messages).toEqual([expect.objectContaining({ type: "error", code: "SchemaUnknown" })]);

    const db = createDatabaseClient({ schema: olderSchema, url, live: true, reconnect: { minDelayMs: 20, maxDelayMs: 100 } });
    cleanups.push(() => db.$close());
    await db.$ready();
    for (let attempt = 0; attempt < 100 && db.$status !== "online"; attempt++) await new Promise((resolve) => setTimeout(resolve, 20));
    expect(db.$status).toBe("online");
    expect(db.$version).toBe("updateAvailable");
  });

  it("stops a client a changed model it uses, refuses its writes and asks for a reload once", async () => {
    const { url } = await serve();
    const asked: number[] = [];
    const db = createDatabaseClient({ schema: otherTagSchema, url, onReloadRequired: () => asked.push(Date.now()) });
    cleanups.push(() => db.$close());
    await db.$ready().catch(() => {});
    await db.$sync().catch(() => {});
    expect(db.$version).toBe("reloadRequired");
    expect(db.$status).toBe("outdated");
    expect(() => db.tag.create({ name: "Lost", color: null })).toThrow(/Schema mismatch/);
    await db.$sync().catch(() => {});
    expect(asked).toHaveLength(1);
  });

  it("asks with confirm by default, in a browser, and reloads when accepted", async () => {
    const { url } = await serve();
    const browser = globalThis as { confirm?: (message: string) => boolean; location?: { reload(): void } };
    const questions: string[] = [];
    let reloads = 0;
    browser.confirm = (message) => (questions.push(message), true);
    browser.location = { reload: () => void reloads++ };
    cleanups.push(() => {
      delete browser.confirm;
      delete browser.location;
    });
    const db = createDatabaseClient({ schema: otherTagSchema, url });
    cleanups.push(() => db.$close());
    await db.$ready().catch(() => {});
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(questions).toEqual(["This app was updated. Reload now to keep working?"]);
    expect(reloads).toBe(1);
  });

  it("reports current for a client on the same schema", async () => {
    const { url } = await serve();
    const db = createDatabaseClient({ schema: serverSchema, url });
    cleanups.push(() => db.$close());
    await db.$ready();
    expect(db.$version).toBe("current");
  });
});
