import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, expect, it } from "vitest";
import { createDatabaseClient, NotAllowedError, type LoadMode } from "@clientdb/client";
import type { BootstrapMessage } from "@clientdb/server";
import { connectClient, createSession, createSyncServer, mintSyncToken, NotAllowedError as ServerNotAllowedError, requestToken, verifySyncToken } from "@clientdb/server";
import { staffClaim, framecastPermissions, framecastSchema, seedFramecast } from "./framecast";
import { describePg, freshEngine } from "./pg";
import { PROTOCOL_VERSION, clientHeaders } from "@clientdb/core";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function framecast() {
  const env = await freshEngine(framecastSchema, framecastPermissions);
  cleanups.push(env.close);
  const ids = await seedFramecast(env.engine);
  await env.engine.idle();
  return { engine: env.engine, ids };
}

async function collect(messages: AsyncIterable<BootstrapMessage>): Promise<Record<string, number>> {
  const rows: Record<string, number> = {};
  for await (const message of messages) if (message.type === "rows") rows[message.model] = (rows[message.model] ?? 0) + message.rows.length;
  return rows;
}

describePg("load modes guarded by the session", () => {
  it('load: "all" bootstraps every model the session reads, only when the session allows it', async () => {
    const { engine, ids } = await framecast();
    const customer = createSession(ids.olga, { load: "all" });
    const all = await collect(engine.bootstrap(customer, { load: "all" }));
    // Olga's personal plan has two payments; the Studio plan she reads as team owner has two more.
    expect(all.payment).toBe(4);
    expect(all.subscription).toBe(2);
    const schemaOnly = await collect(engine.bootstrap(createSession(ids.olga), {}));
    expect(schemaOnly.subscription).toBe(2);

    const refused = engine.bootstrap(createSession(ids.olga), { load: "all" });
    await expect(refused.next()).rejects.toThrow(ServerNotAllowedError);
    await expect(engine.bootstrap(createSession(ids.olga), { load: "all" }).next()).rejects.toMatchObject({ permission: "load" });
  });

  it('a "lazy" session gets no bootstrap rows, can\'t read whole models, and loads by key', async () => {
    const { engine, ids } = await framecast();
    const staff = createSession(ids.sam, { claims: [staffClaim(true)], load: "lazy" });
    await expect(engine.bootstrap(staff, {}).next()).rejects.toThrow(/at most load: "lazy"/);
    expect(await collect(engine.bootstrap(staff, { load: "lazy" }))).toEqual({});
    await expect(engine.partialMany(staff, [{ model: "user", field: null, key: null }])).rejects.toMatchObject({ permission: "load" });
    const olga = await engine.partialMany(staff, [{ model: "user", field: "email", key: "olga@studio.test" }]);
    expect(olga.actions.some((action) => action.type === "upsert" && action.id === ids.olga)).toBe(true);
    await expect(engine.connect({ session: staff, clientId: "c", send: () => {} })).rejects.toThrow(ServerNotAllowedError);
  });

  it("newly granted tokens bring the rows of the client's mode: every model for all, none for lazy", async () => {
    const { engine, ids } = await framecast();
    const all = await connectClient(engine, { viewer: ids.ada, load: "all" });
    const lazy = await connectClient(engine, { viewer: ids.ada, load: "lazy" });
    cleanups.push(all.disconnect, lazy.disconnect);
    const received: string[] = [];
    const sent = await engine.connect({ session: createSession(ids.ada, { load: "lazy" }), clientId: "spy", load: "lazy", send: (packet) => received.push(...packet.actions.map((action) => (action.type === "upsert" ? `upsert ${action.model}` : action.type))) });
    cleanups.push(() => sent.close());
    expect(all.db.payment.where({ subscriptionId: ids.adaPlan }).count).toBe(1);
    expect(all.db.payment.where({ subscriptionId: ids.adaPlan }).status).toBe("complete");

    // Ada joins Studio: her tokens grow, and Studio's team plan with its payments becomes readable.
    await engine.systemWrite([{ type: "create", model: "teamMember", id: "ada-in-studio", data: { id: "ada-in-studio", teamId: ids.studio, userId: ids.ada, role: "admin" } }]);
    await engine.idle();
    expect(all.db.subscription.get(ids.studioPlan)).toBeDefined();
    expect(all.db.payment.where({ subscriptionId: ids.studioPlan }).count).toBe(2);
    expect(all.db.payment.where({ subscriptionId: ids.studioPlan }).status).toBe("complete");
    // A lazy connection hears of its new tokens and loads Studio's rows when they are read: only rows the write
    // itself changed reach it, never the rows its new tokens make readable.
    expect(received).toContain("tokens");
    expect(received).not.toContain("upsert payment");
    expect(received).not.toContain("upsert subscription");
  });

  it("sync tokens carry load and forceSync", async () => {
    const secret = "a-test-secret-that-is-at-least-32-chars";
    const { token } = await mintSyncToken(createSession("olga", { load: "all", forceSync: true }), { secret });
    const verified = await verifySyncToken(token, secret);
    expect(verified?.session).toMatchObject({ viewer: "olga", load: "all", forceSync: true });
    const plain = await verifySyncToken((await mintSyncToken(createSession("max"), { secret })).token, secret);
    expect(plain?.session).toMatchObject({ load: "schema", forceSync: false });
  });

  it("session() rejects an unknown load", () => {
    expect(() => createSession("olga", { load: "everything" as LoadMode })).toThrow(/load: "everything"/);
  });
});

describePg("load modes over HTTP and WebSockets", () => {
  /** Staff tokens are `staff:<id>`, customers' `<id>`; staff sessions load lazily, customers' everything. */
  async function boot() {
    const { engine, ids } = await framecast();
    const sync = createSyncServer(engine, {
      session: (request) => {
        const token = requestToken(request) ?? "";
        const isStaff = token.startsWith("staff:");
        return { viewer: token.replace("staff:", ""), claims: [staffClaim(isStaff)], load: isStaff ? "lazy" : "all", forceSync: isStaff };
      },
    });
    const server: Server = createServer();
    sync.attach(server);
    await new Promise<void>((resolve) => server.listen(0, resolve));
    cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
    cleanups.push(() => sync.close());
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/sync`;
    const client = (token: string, load: LoadMode | undefined, live = false) => {
      const db = createDatabaseClient({ schema: framecastSchema, url, live, load, token: () => token, reconnect: { minDelayMs: 20, maxDelayMs: 100 } });
      cleanups.push(() => db.$close());
      return db;
    };
    return { engine, ids, url, client };
  }

  it("answers 403 NotAllowed with the permission it refused", async () => {
    const { ids, url } = await boot();
    const headers = { authorization: `Bearer staff:${ids.sam}`, ...clientHeaders({ schema: framecastSchema.id, clientId: "test-client" }) };
    const bootstrap = await fetch(`${url}/bootstrap?load=all`, { headers });
    expect(bootstrap.status).toBe(403);
    expect(await bootstrap.json()).toMatchObject({ type: "error", code: "NotAllowed", permission: "load" });
    expect((await fetch(`${url}/bootstrap`, { headers })).status).toBe(403);
    expect((await fetch(`${url}/bootstrap?load=lazy`, { headers })).status).toBe(200);
    expect((await fetch(`${url}/bootstrap?load=everything`, { headers })).status).toBe(400);
    const pull = await fetch(`${url}/pull`, {
      method: "POST",
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify({ sinceSyncId: "0", knownTokens: [] }),
    });
    expect(await pull.json()).toMatchObject({ code: "NotAllowed", permission: "load" });
    const forceSync = await fetch(`${url}/force-sync`, {
      method: "POST",
      headers: { authorization: `Bearer ${ids.olga}`, "content-type": "application/json", ...clientHeaders({ schema: framecastSchema.id, clientId: "test-client" }) },
      body: JSON.stringify({ model: "subscription", ids: [ids.personal] }),
    });
    expect(forceSync.status).toBe(403);
    expect(await forceSync.json()).toMatchObject({ code: "NotAllowed", permission: "forceSync" });
  });

  it("a customer's load: \"all\" client holds every row it reads, and a staff one is refused with NotAllowedError", async () => {
    const { ids, client } = await boot();
    const olga = client(ids.olga, "all");
    await olga.$ready();
    expect(olga.payment.where({ subscriptionId: ids.personal }).count).toBe(2);
    expect(olga.payment.where({ subscriptionId: ids.personal }).status).toBe("complete");

    const sam = client(`staff:${ids.sam}`, "all");
    const refusal = await sam.$ready().then(
      () => null,
      (error: unknown) => error,
    );
    expect(refusal).toBeInstanceOf(NotAllowedError);
    expect(refusal).toMatchObject({ permission: "load", status: 403 });

    const lazySam = client(`staff:${ids.sam}`, "lazy");
    await lazySam.$ready();
    await lazySam.user.where({ email: "ada@lovelace.test" }).preload();
    expect(lazySam.user.get(ids.ada)?.name).toBe("Ada");
    await expect(lazySam.user.preload()).rejects.toBeInstanceOf(NotAllowedError);
  });

  it("a live socket loading more than its session allows is answered NotAllowed and closed with 4403", async () => {
    const { ids, url } = await boot();
    const socket = new WebSocket(`${url.replace("http", "ws")}/live?token=${encodeURIComponent(`staff:${ids.sam}`)}`);
    const messages: { type: string; code?: string; permission?: string }[] = [];
    const closed = new Promise<number>((resolve) => socket.addEventListener("close", (event) => resolve(event.code)));
    socket.addEventListener("message", (event) => messages.push(JSON.parse(String(event.data))));
    await new Promise((resolve) => socket.addEventListener("open", resolve));
    socket.send(JSON.stringify({ type: "hello", protocol: PROTOCOL_VERSION, schema: framecastSchema.id, clientId: "c", sinceSyncId: null, knownTokens: [], planHash: null, load: "all" }));
    expect(await closed).toBe(4403);
    expect(messages.find((message) => message.type === "error")).toMatchObject({ code: "NotAllowed", permission: "load" });
  });

  it("a session check that lowers the session's load below the connection's refuses it", async () => {
    const { engine, ids } = await framecast();
    const ada = await connectClient(engine, { viewer: ids.ada, load: "all" });
    cleanups.push(ada.disconnect);
    await expect(ada.setSession({ sessionLoad: "schema" })).rejects.toThrow(ServerNotAllowedError);
  });
});
