import { createServer, type Server } from "node:http";
import { clientHeaders } from "@clientdb/core";
import type { AddressInfo } from "node:net";
import { serve } from "@hono/node-server";
import express from "express";
import Fastify from "fastify";
import { Hono } from "hono";
import { WebSocket as NodeWebSocket } from "ws";
import { afterEach, describe, expect, it } from "vitest";
import { createDatabaseClient } from "@clientdb/client";
import { issuesSchema } from "@clientdb/fixtures";
import { generateId } from "@clientdb/schema";
import { createSyncServer, requestToken, type AuthRequest, type SessionFn, type SyncEngine, type SyncServerOptions } from "@clientdb/server";
import { issuesPermissions } from "./issuesPermissions";
import { describePg, freshEngine } from "./pg";

const ids = { alice: generateId(), bob: generateId(), team: generateId(), issue: generateId() };
const tenant = "node";

async function seed(engine: SyncEngine) {
  await engine.systemWrite(
    [
      { type: "create", model: "user", id: ids.alice, data: { id: ids.alice, name: "Alice" } },
      { type: "create", model: "user", id: ids.bob, data: { id: ids.bob, name: "Bob" } },
      { type: "create", model: "team", id: ids.team, data: { id: ids.team, name: "T" } },
      { type: "create", model: "teamMember", id: generateId(), data: { id: generateId(), userId: ids.alice, teamId: ids.team, role: "admin" } },
      { type: "create", model: "teamMember", id: generateId(), data: { id: generateId(), userId: ids.bob, teamId: ids.team, role: "member" } },
      { type: "create", model: "issue", id: ids.issue, data: { id: ids.issue, teamId: ids.team, title: "First", hidden: false, assigneeId: null, updatedAt: 1, archivedAt: null, archivedBy: null } },
    ],
    { tenant },
  );
  await engine.idle();
}

const until = async (predicate: () => boolean, timeoutMs = 5000) => {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error("timed out waiting for condition");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
};

/** Test auth: the bearer token is the viewer id; "boom" stands for an auth service that is down. */
const session: SessionFn<AuthRequest> = (request) => {
  const token = requestToken(request);
  if (token === "boom") throw new Error("auth service down");
  return token ? { viewer: token, tenant } : null;
};

const listening = (server: Server) => new Promise<number>((resolve) => (server.listening ? resolve((server.address() as AddressInfo).port) : server.once("listening", () => resolve((server.address() as AddressInfo).port))));

const closeServer = (server: Server) =>
  new Promise<void>((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections();
  });

type Setup = (engine: SyncEngine, options?: Partial<SyncServerOptions>) => Promise<{ port: number; close(): Promise<void> }>;

const setups: Record<string, Setup> = {
  "node:http": async (engine, options) => {
    const syncServer = createSyncServer(engine, { session, ...options });
    const server = createServer((request, response) => {
      if (request.url === "/health") return void response.end("ok");
      syncServer.middleware(request, response);
    });
    syncServer.attachWebSocket(server);
    server.listen(0);
    const port = await listening(server);
    return {
      port,
      close: async () => {
        await syncServer.close();
        await closeServer(server);
      },
    };
  },
  express: async (engine, options) => {
    const syncServer = createSyncServer(engine, { session, ...options });
    const app = express();
    app.get("/health", (_request, response) => {
      response.send("ok");
    });
    // A body parser that runs first has already read the body; the middleware takes it from `req.body`.
    app.use(express.json());
    app.use(syncServer.middleware);
    const server = app.listen(0);
    syncServer.attachWebSocket(server);
    const port = await listening(server);
    return {
      port,
      close: async () => {
        await syncServer.close();
        await closeServer(server);
      },
    };
  },
  fastify: async (engine, options) => {
    const syncServer = createSyncServer(engine, { session, ...options });
    const app = Fastify();
    app.get("/health", async () => {
      return "ok";
    });
    await app.register(syncServer.fastify);
    await app.listen({ port: 0, host: "127.0.0.1" });
    return {
      port: (app.server.address() as AddressInfo).port,
      close: async () => {
        await app.close();
      },
    };
  },
  hono: async (engine, options) => {
    const syncServer = createSyncServer(engine, { session, ...options });
    const app = new Hono();
    app.get("/health", (context) => {
      return context.text("ok");
    });
    app.all("/api/sync/*", (context) => {
      return syncServer.fetch(context.req.raw);
    });
    const server = serve({ fetch: app.fetch, port: 0 }) as Server;
    syncServer.attachWebSocket(server);
    const port = await listening(server);
    return {
      port,
      close: async () => {
        await syncServer.close();
        await closeServer(server);
      },
    };
  },
};

describePg("Node.js servers", () => {
  const cleanups: (() => Promise<void> | void)[] = [];
  afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  });

  async function boot(setup: Setup, options?: Partial<SyncServerOptions>) {
    const env = await freshEngine(issuesSchema, issuesPermissions);
    cleanups.push(env.close);
    await seed(env.engine);
    const server = await setup(env.engine, options);
    cleanups.push(server.close);
    const origin = `http://127.0.0.1:${server.port}`;
    const client = (viewerId: string) => {
      const db = createDatabaseClient({ schema: issuesSchema, url: `${origin}/api/sync`, live: true, token: () => viewerId, reconnect: { minDelayMs: 20, maxDelayMs: 100 } });
      cleanups.push(() => db.$close());
      return db;
    };
    return { engine: env.engine, origin, client, server };
  }

  for (const [name, setup] of Object.entries(setups)) {
    it(`${name}: bootstrap, push, live updates over the socket and partial loads`, async () => {
      const { origin, client, engine } = await boot(setup);
      expect(await (await fetch(`${origin}/health`)).text()).toContain("ok");

      const alice = client(ids.alice);
      const bob = client(ids.bob);
      await Promise.all([alice.$ready(), bob.$ready()]);
      expect(alice.issue.get(ids.issue)?.title).toBe("First");
      await until(() => bob.$status === "online");

      await alice.issue.get(ids.issue)!.update({ title: "Live" }).confirmed;
      await until(() => bob.issue.get(ids.issue)?.title === "Live");

      const transaction = { clientId: "http-client", clientTransactionId: generateId(), operations: [{ type: "create", model: "comment", id: generateId(), data: { issueId: ids.issue, body: "over HTTP" } }] };
      const push = await fetch(`${origin}/api/sync/pull`, {
        method: "POST",
        headers: { authorization: `Bearer ${ids.alice}`, "content-type": "application/json", ...clientHeaders({ schema: issuesSchema.id, clientId: "http-client" }) },
        body: JSON.stringify({ sinceSyncId: "0", knownTokens: [], transactions: [transaction] }),
      });
      expect(JSON.parse((await push.text()).trim().split("\n").at(-1)!)).toMatchObject({ type: "end", confirmed: [transaction.clientTransactionId] });

      const issue = bob.issue.get(ids.issue)!;
      await issue.comments.preload();
      expect(issue.comments.all.map((comment) => comment.body)).toEqual(["over HTTP"]);
      await engine.idle();
    });
  }

  it("answers CORS preflights and cross-origin requests from allowed origins only", async () => {
    const { origin } = await boot(setups.express!, { cors: { origin: ["https://app.example.com"], credentials: true } });
    const preflight = await fetch(`${origin}/api/sync/pull`, {
      method: "OPTIONS",
      headers: { origin: "https://app.example.com", "access-control-request-method": "POST", "access-control-request-headers": "authorization,content-type" },
    });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("access-control-allow-origin")).toBe("https://app.example.com");
    expect(preflight.headers.get("access-control-allow-credentials")).toBe("true");
    expect(preflight.headers.get("access-control-allow-headers")).toBe("authorization,content-type");

    const allowed = await fetch(`${origin}/api/sync/bootstrap`, { headers: { origin: "https://app.example.com", "clientdb-protocol": "4" } });
    expect(allowed.status).toBe(401);
    expect(allowed.headers.get("access-control-allow-origin")).toBe("https://app.example.com");
    await allowed.body?.cancel();

    const other = await fetch(`${origin}/api/sync/pull`, { method: "OPTIONS", headers: { origin: "https://evil.example.com", "access-control-request-method": "POST" } });
    expect(other.headers.get("access-control-allow-origin")).toBeNull();

    const socket = await new Promise<string>((resolve) => {
      const ws = new NodeWebSocket(`${origin.replace("http", "ws")}/api/sync/live?token=${ids.alice}`, { origin: "https://evil.example.com" });
      ws.on("open", () => resolve("open"));
      ws.on("unexpected-response", (_request, response) => resolve(String(response.statusCode)));
    });
    expect(socket).toBe("403");
  });

  for (const name of ["node:http", "fastify"]) {
    it(`${name}: refuses bodies over the limit and answers 500 when session() throws`, async () => {
      const { origin } = await boot(setups[name]!, { bodyLimit: 1024 });
      const big = await fetch(`${origin}/api/sync/pull`, {
        method: "POST",
        headers: { authorization: `Bearer ${ids.alice}`, "content-type": "application/json", ...clientHeaders({ schema: issuesSchema.id, clientId: "test-client" }) },
        body: JSON.stringify({ sinceSyncId: "0", knownTokens: [], padding: "x".repeat(4096) }),
      });
      expect(big.status).toBe(413);
      expect(await big.json()).toMatchObject({ type: "error", code: "BadRequest" });

      const broken = await fetch(`${origin}/api/sync/pull`, {
        method: "POST",
        headers: { authorization: "Bearer boom", "content-type": "application/json", ...clientHeaders({ schema: issuesSchema.id, clientId: "test-client" }) },
        body: JSON.stringify({ sinceSyncId: "0", knownTokens: [] }),
      });
      expect(broken.status).toBe(500);
      expect(await broken.json()).toMatchObject({ type: "error", code: "Internal" });
    });
  }

  it("leaves other upgrade listeners alone and closes gracefully", async () => {
    const env = await freshEngine(issuesSchema, issuesPermissions);
    cleanups.push(env.close);
    await seed(env.engine);
    const syncServer = createSyncServer(env.engine, { session });
    const server = createServer();
    syncServer.attach(server);
    const otherUpgrades: string[] = [];
    server.on("upgrade", (request, socket) => {
      if (request.url === "/other") {
        otherUpgrades.push(request.url);
        socket.end("HTTP/1.1 418 I'm a teapot\r\nContent-Length: 0\r\n\r\n");
      }
    });
    server.listen(0);
    const port = await listening(server);
    cleanups.push(() => closeServer(server));

    await new Promise<void>((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/other`);
      ws.onerror = () => resolve();
    });
    expect(otherUpgrades).toEqual(["/other"]);

    const alice = createDatabaseClient({ schema: issuesSchema, url: `http://127.0.0.1:${port}/api/sync`, live: true, token: () => ids.alice, reconnect: { minDelayMs: 20, maxDelayMs: 100 } });
    cleanups.push(() => alice.$close());
    await alice.$ready();
    await until(() => alice.$status === "online");

    await syncServer.close();
    await until(() => alice.$status !== "online");
    const refused = await new Promise<string>((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/api/sync/live?token=${ids.alice}`);
      ws.onopen = () => resolve("open");
      ws.onerror = () => resolve("refused");
    });
    expect(refused).toBe("refused");
  });

  describe("sync barriers on a live socket", () => {
    /** A live client on an engine with no background sequencer: only a barrier (or a request) delivers writes. */
    async function quietLiveClient() {
      const { engine, origin } = await boot(setups["node:http"]!, { start: false });
      await engine.stop();
      const pulls: string[] = [];
      const db = createDatabaseClient({
        schema: issuesSchema,
        url: `${origin}/api/sync`,
        live: true,
        token: () => ids.alice,
        reconnect: { minDelayMs: 20, maxDelayMs: 100 },
        fetch: (input, init) => {
          if (String(input).endsWith("/pull")) pulls.push(String(input));
          return fetch(input, init);
        },
      });
      cleanups.push(() => db.$close());
      await db.$ready();
      await until(() => db.$status === "online");
      return { engine, db, pulls };
    }

    const rename = (engine: SyncEngine, title: string) => {
      return engine.systemWrite([{ type: "update", model: "issue", id: ids.issue, data: { title } }], { tenant });
    };

    it("$sync() resolves once writes committed before it are delivered on the socket, without a pull", async () => {
      const { engine, db, pulls } = await quietLiveClient();
      await rename(engine, "Committed before");
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(db.issue.get(ids.issue)?.title).toBe("First");
      await db.$sync();
      expect(db.issue.get(ids.issue)?.title).toBe("Committed before");
      expect(pulls).toEqual([]);
    });

    it("$sync() sends this tab's writes first and resolves with them confirmed", async () => {
      const { db } = await quietLiveClient();
      db.issue.get(ids.issue)!.update({ title: "Mine" });
      expect(db.$pendingCount).toBe(1);
      await db.$sync();
      expect(db.$pendingCount).toBe(0);
      expect(db.issue.get(ids.issue)?.title).toBe("Mine");
    });

    it("$action resolves once the backend's writes are on the device", async () => {
      const { engine, db } = await quietLiveClient();
      const result = await db.$action(async () => {
        await rename(engine, "From the backend");
        return "done";
      });
      expect(result).toBe("done");
      expect(db.issue.get(ids.issue)?.title).toBe("From the backend");
    });
  });
});
