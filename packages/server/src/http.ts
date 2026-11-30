import type { IncomingMessage, Server, ServerResponse } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocketServer, type WebSocket } from "ws";
import type { SyncPacket, WireTx } from "@clientdb/client";
import type { Connection, SyncEngine } from "./engine";

export interface AuthContext {
  readonly tenantId: string;
  /** Member id; `null` for anonymous (public, read-only) sessions. */
  readonly viewerId: string | null;
}

export interface AuthRequest {
  readonly headers: IncomingMessage["headers"];
  readonly url: URL;
}

export interface SyncServerOptions {
  /** Verifies credentials (header or `token` query parameter; browsers can't set WebSocket headers). Return null to refuse. */
  readonly authenticate: (request: AuthRequest) => Promise<AuthContext | null> | AuthContext | null;
  readonly basePath?: string;
}

/** Client → server WebSocket messages. */
export type ClientMessage =
  | { readonly t: "hello"; readonly clientId: string; readonly since: string | null; readonly knownGroups: readonly string[]; readonly clientIds?: readonly string[] }
  | { readonly t: "txs"; readonly txs: readonly WireTx[] };

/** Server → client WebSocket messages. */
export type ServerMessage = { readonly t: "packet"; readonly packet: SyncPacket } | { readonly t: "error"; readonly code: string; readonly message: string };

async function writeLine(res: ServerResponse, value: unknown) {
  if (!res.write(`${JSON.stringify(value)}\n`)) await new Promise((resolve) => res.once("drain", resolve));
}

/**
 * HTTP + WebSocket front for a `SyncEngine`:
 * - `GET {base}/bootstrap`: NDJSON stream (meta, rows per model, done markers, end).
 * - `GET {base}/partial?model=&field=&key=`: JSON array of upsert actions for a partial model.
 * - `WS  {base}/live`: hello (resume point), then packets down and transactions up.
 */
export function createSyncServer(engine: SyncEngine, options: SyncServerOptions) {
  const base = options.basePath ?? "/sync";
  const wss = new WebSocketServer({ noServer: true });
  const sockets = new Set<WebSocket>();

  async function auth(req: IncomingMessage): Promise<{ ctx: AuthContext; url: URL } | null> {
    const url = new URL(req.url ?? "/", "http://localhost");
    const ctx = await options.authenticate({ headers: req.headers, url });
    return ctx ? { ctx, url } : null;
  }

  async function handleRequest(req: IncomingMessage, res: ServerResponse): Promise<boolean> {
    const url = new URL(req.url ?? "/", "http://localhost");
    if (!url.pathname.startsWith(base)) return false;
    const authed = await auth(req);
    if (!authed) {
      res.writeHead(401, { "content-type": "application/json" }).end(JSON.stringify({ error: "unauthorized" }));
      return true;
    }
    const { ctx } = authed;
    try {
      if (url.pathname === `${base}/bootstrap` && req.method === "GET") {
        res.writeHead(200, { "content-type": "application/x-ndjson", "cache-control": "no-store" });
        for await (const message of engine.bootstrap(ctx.tenantId, ctx.viewerId)) await writeLine(res, message);
        res.end();
        return true;
      }
      if (url.pathname === `${base}/partial` && req.method === "GET") {
        const model = url.searchParams.get("model") ?? "";
        const field = url.searchParams.get("field");
        const key = url.searchParams.get("key");
        const actions = await engine.partial(ctx.tenantId, ctx.viewerId, model, field || null, key);
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(actions));
        return true;
      }
      res.writeHead(404).end();
    } catch (error) {
      if (!res.headersSent) res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: (error as Error).message }));
    }
    return true;
  }

  function handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer) {
    const url = new URL(req.url ?? "/", "http://localhost");
    if (url.pathname !== `${base}/live`) return false;
    void auth(req).then((authed) => {
      if (!authed) {
        socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
        socket.destroy();
        return;
      }
      wss.handleUpgrade(req, socket, head, (ws) => session(ws, authed.ctx));
    });
    return true;
  }

  function session(ws: WebSocket, ctx: AuthContext) {
    sockets.add(ws);
    let connection: Connection | null = null;
    const pending: ClientMessage[] = [];
    const send = (message: ServerMessage) => {
      if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(message));
    };
    const alive = setInterval(() => ws.ping(), 25_000);

    ws.on("message", async (raw) => {
      let message: ClientMessage;
      try {
        message = JSON.parse(String(raw)) as ClientMessage;
      } catch {
        send({ t: "error", code: "BadMessage", message: "invalid JSON" });
        return;
      }
      if (message.t === "hello") {
        if (connection) return;
        connection = await engine.connect({
          tenantId: ctx.tenantId,
          viewerId: ctx.viewerId,
          clientId: message.clientId,
          since: message.since === null ? null : Number(message.since),
          knownGroups: message.knownGroups,
          clientIds: message.clientIds,
          send: (packet) => send({ t: "packet", packet }),
        });
        for (const queued of pending.splice(0)) if (queued.t === "txs") void connection.mutate(queued.txs);
        return;
      }
      if (message.t === "txs") {
        if (ctx.viewerId === null) {
          send({ t: "error", code: "Forbidden", message: "anonymous sessions are read-only" });
          return;
        }
        if (!connection) pending.push(message);
        else void connection.mutate(message.txs);
      }
    });
    ws.on("close", () => {
      clearInterval(alive);
      sockets.delete(ws);
      connection?.close();
    });
  }

  return {
    handleRequest,
    handleUpgrade,
    /** Wires the handlers into a Node HTTP server. */
    attach(server: Server) {
      server.on("request", (req, res) => {
        void handleRequest(req, res).then((handled) => {
          if (!handled) res.writeHead(404).end();
        });
      });
      server.on("upgrade", (req, socket, head) => {
        if (!handleUpgrade(req, socket, head)) socket.destroy();
      });
    },
    close() {
      for (const ws of sockets) ws.terminate();
      wss.close();
    },
  };
}
