import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { WebSocket as NodeWebSocket } from "ws";
import { afterEach, expect, it } from "vitest";
import { issuesSchema } from "@clientdb/fixtures";
import { generateId } from "@clientdb/schema";
import { createSession, createSyncServer, mintSyncToken, type AuthRequest, type SyncEngine, type SyncServerOptions } from "@clientdb/server";
import { issuesPermissions } from "./issuesPermissions";
import { describePg, freshEngine } from "./pg";

const tenant = "security";
const secret = "a-sync-token-secret-of-at-least-32-characters";
const ids = { alice: generateId(), team: generateId(), issue: generateId() };

/** Cookie auth, as with a framework session: the browser attaches `sid` to every request, cross-site ones included. */
const cookieSession = (request: AuthRequest) => {
  const cookie = String(request.headers.cookie ?? "");
  return cookie.includes(`sid=${ids.alice}`) ? { viewer: ids.alice, tenant } : null;
};

async function seed(engine: SyncEngine) {
  await engine.systemWrite(
    [
      { type: "create", model: "user", id: ids.alice, data: { id: ids.alice, name: "Alice" } },
      { type: "create", model: "team", id: ids.team, data: { id: ids.team, name: "T" } },
      { type: "create", model: "teamMember", id: generateId(), data: { id: generateId(), userId: ids.alice, teamId: ids.team, role: "admin" } },
      { type: "create", model: "issue", id: ids.issue, data: { id: ids.issue, teamId: ids.team, title: "First", hidden: false, assigneeId: null, updatedAt: 1, archivedAt: null, archivedBy: null } },
    ],
    { tenant },
  );
  await engine.idle();
}

/** How the server answers a WebSocket upgrade: "open" or the HTTP status it refused with. */
const upgradeOutcome = (url: string, headers: Record<string, string>, origin?: string) => {
  return new Promise<string>((resolve) => {
    const socket = new NodeWebSocket(url, { headers, ...(origin === undefined ? {} : { origin }) });
    socket.on("open", () => {
      socket.close();
      resolve("open");
    });
    socket.on("unexpected-response", (_request, response) => {
      resolve(String(response.statusCode));
    });
    socket.on("error", () => resolve("error"));
  });
};

describePg("transport security", () => {
  const cleanups: (() => Promise<void> | void)[] = [];
  afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  });

  async function boot(options: Partial<SyncServerOptions> = {}) {
    const env = await freshEngine(issuesSchema, issuesPermissions);
    cleanups.push(env.close);
    await seed(env.engine);
    const syncServer = createSyncServer(env.engine, { session: cookieSession, ...options });
    const server: Server = createServer();
    syncServer.attach(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    cleanups.push(
      () =>
        new Promise<void>((resolve) => {
          server.close(() => resolve());
          server.closeAllConnections();
        }),
    );
    cleanups.push(() => syncServer.close());
    const host = `127.0.0.1:${(server.address() as AddressInfo).port}`;
    return { engine: env.engine, host, http: `http://${host}/api/sync`, live: `ws://${host}/api/sync/live` };
  }

  it("refuses WebSockets that a page on another site opens with the viewer's cookies", async () => {
    const { host, live } = await boot();
    const cookie = { cookie: `sid=${ids.alice}` };
    expect(await upgradeOutcome(live, cookie, "https://evil.example.com")).toBe("403");
    expect(await upgradeOutcome(live, cookie, "null")).toBe("403");
    expect(await upgradeOutcome(live, cookie, `http://${host}`)).toBe("open");
    // Native clients send no Origin.
    expect(await upgradeOutcome(live, cookie)).toBe("open");
  });

  it("lets other origins open WebSockets with a sync token, and with cookies only where cors allows them", async () => {
    const { live } = await boot({ tokens: { secret } });
    const { token } = await mintSyncToken(createSession(ids.alice, { tenant }), { secret });
    expect(await upgradeOutcome(`${live}?token=${token}`, {}, "https://app.example.com")).toBe("open");
    expect(await upgradeOutcome(live, { cookie: `sid=${ids.alice}` }, "https://app.example.com")).toBe("403");

    const withCors = await boot({ tokens: { secret }, cors: { origin: "https://app.example.com", credentials: true } });
    expect(await upgradeOutcome(withCors.live, { cookie: `sid=${ids.alice}` }, "https://app.example.com")).toBe("open");
    expect(await upgradeOutcome(withCors.live, { cookie: `sid=${ids.alice}` }, "https://evil.example.com")).toBe("403");
    expect(await upgradeOutcome(`${withCors.live}?token=${token}`, {}, "https://evil.example.com")).toBe("403");
  });

  it("refuses POST bodies that are not JSON, so a cross-site form can't push with the viewer's cookies", async () => {
    const { engine, http } = await boot();
    const transaction = {
      clientId: "forged",
      clientTransactionId: generateId(),
      operations: [{ type: "update", model: "issue", id: ids.issue, data: { title: "Forged" } }],
    };
    // What `<form enctype="text/plain">` or `fetch(…, { mode: "no-cors" })` can send without a preflight.
    for (const contentType of ["text/plain", "application/x-www-form-urlencoded", "multipart/form-data; boundary=x", null]) {
      const response = await fetch(`${http}/push`, {
        method: "POST",
        headers: { cookie: `sid=${ids.alice}`, "clientdb-schema": issuesSchema.id, ...(contentType ? { "content-type": contentType } : {}) },
        body: JSON.stringify({ clientId: "forged", transactions: [transaction] }),
      });
      expect(response.status).toBe(415);
      await response.body?.cancel();
    }
    const pull = await fetch(`${http}/pull`, {
      method: "POST",
      headers: { cookie: `sid=${ids.alice}`, "clientdb-schema": issuesSchema.id, "content-type": "text/plain" },
      body: JSON.stringify({ protocol: 1, clientId: "forged", since: "0", transactions: [transaction] }),
    });
    expect(pull.status).toBe(415);
    await pull.body?.cancel();
    await engine.idle();
    const pushed = await fetch(`${http}/push`, {
      method: "POST",
      headers: { cookie: `sid=${ids.alice}`, "clientdb-schema": issuesSchema.id, "content-type": "application/json; charset=utf-8" },
      body: JSON.stringify({ clientId: "app", transactions: [] }),
    });
    expect(pushed.status).toBe(200);
    const stored = await engine.pool.query(`SELECT title FROM m_issue WHERE id = $1`, [ids.issue]);
    expect(stored.rows[0]?.title).toBe("First");
  });

  it("reads tokens from the query string on WebSocket upgrades only, where they can't end up in links and Referer headers", async () => {
    const { http, live } = await boot({ tokens: { secret } });
    const { token } = await mintSyncToken(createSession(ids.alice, { tenant }), { secret });
    const inQuery = await fetch(`${http}/bootstrap?token=${token}`, { headers: { "clientdb-schema": issuesSchema.id } });
    expect(inQuery.status).toBe(401);
    await inQuery.body?.cancel();
    const inHeader = await fetch(`${http}/bootstrap`, { headers: { authorization: `Bearer ${token}`, "clientdb-schema": issuesSchema.id } });
    expect(inHeader.status).toBe(200);
    await inHeader.body?.cancel();
    expect(await upgradeOutcome(`${live}?token=${token}`, {})).toBe("open");
  });
});
