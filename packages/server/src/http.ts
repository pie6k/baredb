import type { IncomingMessage, Server, ServerResponse } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocketServer, type WebSocket } from "ws";
import { PROTOCOL_VERSION, type ClientMessage, type ServerMessage } from "@clientdb/core";
import { Readable } from "node:stream";
import type { Connection, SyncEngine } from "./engine";
import { createFetchHandler, type AuthContext } from "./fetch";

export type { AuthContext } from "./fetch";

/** The client's token: `Authorization: Bearer …` (HTTP) or `?token=` (WebSocket, where browsers can't set headers). */
export function requestToken(request: { readonly headers: IncomingMessage["headers"] | Headers; readonly url: URL | string }): string | null {
  const header = request.headers instanceof Headers ? request.headers.get("authorization") : (request.headers.authorization ?? null);
  if (header?.startsWith("Bearer ")) return header.slice(7);
  return new URL(request.url).searchParams.get("token");
}

export interface AuthRequest {
  readonly headers: IncomingMessage["headers"];
  readonly url: URL;
}

export interface SyncServerOptions {
  /** Verifies credentials (header or `token` query parameter; browsers can't set WebSocket headers). Return null to refuse. */
  readonly authenticate: (request: AuthRequest) => Promise<AuthContext | null> | AuthContext | null;
  readonly basePath?: string;
  /** Sequence inline after pushes and before pulls (default true; safe alongside a background sequencer). */
  readonly inlineSequencing?: boolean;
}

export type { ClientMessage, ServerMessage };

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

  const fetchHandler = createFetchHandler(engine, {
    authenticate: (request) => options.authenticate({ headers: Object.fromEntries(request.headers) as IncomingMessage["headers"], url: new URL(request.url) }),
    inlineSequencing: options.inlineSequencing,
  });

  /** Bridges a Node request to the fetch-standard handler (bootstrap, pull, push, partial). */
  async function handleRequest(req: IncomingMessage, res: ServerResponse): Promise<boolean> {
    const url = new URL(req.url ?? "/", "http://localhost");
    if (!url.pathname.startsWith(base)) return false;
    const hasBody = req.method !== "GET" && req.method !== "HEAD";
    const headers = new Headers();
    for (const [key, value] of Object.entries(req.headers)) if (typeof value === "string") headers.set(key, value);
    const request = new Request(new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`), {
      method: req.method,
      headers,
      body: hasBody ? (Readable.toWeb(req) as ReadableStream) : undefined,
      duplex: hasBody ? "half" : undefined,
    } as RequestInit);
    const response = await fetchHandler(request);
    res.writeHead(response.status, Object.fromEntries(response.headers));
    if (!response.body) {
      res.end();
      return true;
    }
    const reader = response.body.getReader();
    res.on("close", () => void reader.cancel().catch(() => {}));
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!res.write(value)) await new Promise((resolve) => res.once("drain", resolve));
    }
    res.end();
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
        if (message.protocol !== PROTOCOL_VERSION) {
          send({ t: "error", code: "ProtocolMismatch", message: `server speaks protocol ${PROTOCOL_VERSION}` });
          ws.close();
          return;
        }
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
