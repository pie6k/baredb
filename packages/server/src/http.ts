import type { IncomingMessage, ServerResponse } from "node:http";
import type { Http2ServerRequest, Http2ServerResponse } from "node:http2";
import { Readable, type Duplex } from "node:stream";
import { WebSocketServer, type WebSocket } from "ws";
import { PROTOCOL_VERSION, type ClientMessage, type ServerMessage } from "@clientdb/core";
import type { Connection, SyncEngine } from "./engine";
import { authContext, requestToken, verifySyncToken, type AuthContext, type SyncTokenOptions, type ViewerFn } from "./auth";
import { createFetchHandler, DEFAULT_BODY_LIMIT, originAllowed, type CorsOptions } from "./fetch";

export interface AuthRequest {
  readonly headers: IncomingMessage["headers"];
  readonly url: URL;
  /**
   * The Node request, with whatever your middleware added to it (e.g. `req.session`). Absent on
   * `syncServer.fetch`. WebSocket upgrades skip Express and Fastify middleware, so prefer the headers.
   */
  readonly raw?: IncomingMessage;
}

export interface SyncServerOptions {
  /**
   * Who is connecting: the id of a row of the viewer model, or null. Browsers can't set WebSocket headers,
   * so tokens arrive as `?token=` there (`requestToken(request)` reads both); `verifyJwt` does it for you.
   */
  readonly viewer: ViewerFn<AuthRequest>;
  /** Serve viewers that resolve to null as anonymous, read-only sessions (default: 401). */
  readonly anonymous?: boolean;
  /** Accept sync tokens minted by a handler with the same `tokens.secret` (and serve `GET {base}/token`). */
  readonly tokens?: SyncTokenOptions;
  /**
   * Start the engine's sequencer and log fanout (`engine.start()`), which live connections need. Default
   * true (and `close()` stops it again); pass false when you start and stop the engine yourself.
   */
  readonly start?: boolean;
  /** Where the endpoints and `/live` are served (default `"/api/sync"`, the client's default `url`). */
  readonly basePath?: string;
  /** Sequence inline after pushes and before pulls, bootstraps and lazy loads (default true; safe alongside a background sequencer). */
  readonly inlineSequencing?: boolean;
  /** Warn on the first request about rows written outside clientdb (default: on unless `NODE_ENV` is `production`). */
  readonly warnUntracked?: boolean;
  /** Answer browsers on other origins. Also refuses WebSockets from origins it doesn't allow. */
  readonly cors?: CorsOptions;
  /** Largest request body and WebSocket message in bytes (default 16 MiB). */
  readonly bodyLimit?: number;
}

export type { ClientMessage, ServerMessage };

/** A Node request as Express and Connect hand it over: mounted paths keep the full path in `originalUrl`. */
export type NodeRequest = IncomingMessage & { readonly originalUrl?: string; readonly body?: unknown };

/** Any server that emits Node's `upgrade` event: `node:http`, `node:https`, `app.listen()`, Hono's `serve()`. */
export interface UpgradeServer {
  on(event: "upgrade", listener: (request: IncomingMessage, socket: Duplex, head: Buffer) => void): unknown;
  listenerCount(event: "upgrade"): number;
}

/** The parts of a Fastify instance the plugin uses. */
export interface FastifyInstanceLike {
  readonly server: UpgradeServer;
  removeAllContentTypeParsers(): void;
  addContentTypeParser(
    contentType: string,
    options: { parseAs: "buffer"; bodyLimit: number },
    parser: (request: unknown, body: Buffer, done: (error: Error | null, body?: Buffer) => void) => void,
  ): unknown;
  route(options: {
    method: ("GET" | "POST" | "OPTIONS")[];
    url: string;
    handler: (
      request: { readonly raw: IncomingMessage | Http2ServerRequest; readonly body: unknown },
      reply: { readonly raw: ServerResponse | Http2ServerResponse; hijack(): void },
    ) => Promise<void>;
  }): unknown;
  addHook(name: "onClose", hook: () => Promise<void>): unknown;
}

/** A Node request as a fetch `Request`. A body a framework already read (`req.body`) is passed on as is. */
function toFetchRequest(req: NodeRequest, body: unknown): Request {
  const url = new URL(req.originalUrl ?? req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers)) {
    if (name.startsWith(":") || value === undefined) continue;
    for (const item of Array.isArray(value) ? value : [value]) headers.append(name, item);
  }
  if (req.method === "GET" || req.method === "HEAD") return new Request(url, { method: req.method, headers });
  let init: BodyInit | ReadableStream | undefined;
  if (body === undefined) init = req.readableEnded ? undefined : (Readable.toWeb(req) as ReadableStream);
  else if (typeof body === "string" || body instanceof Uint8Array) init = body as BodyInit;
  else init = JSON.stringify(body);
  if (body !== undefined) {
    headers.delete("content-length");
    headers.delete("transfer-encoding");
  }
  return new Request(url, { method: req.method, headers, body: init, duplex: "half" } as RequestInit);
}

async function sendFetchResponse(res: ServerResponse, response: Response) {
  res.statusCode = response.status;
  response.headers.forEach((value, name) => {
    if (name !== "set-cookie") res.setHeader(name, value);
  });
  const cookies = response.headers.getSetCookie();
  if (cookies.length) res.setHeader("set-cookie", cookies);
  if (!response.body) {
    res.end();
    return;
  }
  const reader = response.body.getReader();
  res.on("close", () => void reader.cancel().catch(() => {}));
  for (;;) {
    const { done, value } = await reader.read();
    if (done || res.destroyed) break;
    if (!res.write(value)) {
      await new Promise((resolve) => {
        res.once("drain", resolve);
        res.once("close", resolve);
      });
    }
  }
  res.end();
}

/**
 * HTTP + WebSocket front for a `SyncEngine` on Node:
 * - `{base}/bootstrap`, `/pull`, `/push`, `/partial`, `/query` (and `/token`): the fetch handler's endpoints.
 * - `WS  {base}/live`: hello (resume point), then packets down and transactions up.
 *
 * Plug it in with `attach(server)` (node:http), `middleware` (Express, Connect), `fastify` (a Fastify
 * plugin) or `fetch` (Hono, Bun); `attachWebSocket(server)` adds the socket to a server you created.
 */
export function createSyncServer(engine: SyncEngine, options: SyncServerOptions) {
  const base = (options.basePath ?? "/api/sync").replace(/\/$/, "");
  const bodyLimit = options.bodyLimit ?? DEFAULT_BODY_LIMIT;
  const startsEngine = options.start !== false;
  if (startsEngine) void engine.start().catch((error: Error) => console.error("clientdb: engine.start() failed", error));
  const wss = new WebSocketServer({ noServer: true, maxPayload: bodyLimit });
  const sockets = new Set<WebSocket>();
  const rawRequests = new WeakMap<Request, IncomingMessage>();
  let closing: Promise<void> | null = null;

  async function auth(req: IncomingMessage): Promise<{ ctx: AuthContext; url: URL } | null> {
    const url = new URL(req.url ?? "/", "http://localhost");
    const request = { headers: req.headers, url, raw: req };
    const token = options.tokens ? requestToken(request) : null;
    const claims = token && options.tokens ? await verifySyncToken(token, options.tokens.secret) : null;
    const ctx = claims
      ? authContext({ viewer: typeof claims.sub === "string" ? claims.sub : null, tenant: typeof claims.tid === "string" ? claims.tid : null }, options.anonymous === true)
      : authContext(await options.viewer(request), options.anonymous === true);
    return ctx ? { ctx, url } : null;
  }

  const fetchHandler = createFetchHandler(engine, {
    viewer: (request) => {
      return options.viewer({ headers: Object.fromEntries(request.headers) as IncomingMessage["headers"], url: new URL(request.url), raw: rawRequests.get(request) });
    },
    anonymous: options.anonymous,
    tokens: options.tokens,
    inlineSequencing: options.inlineSequencing,
    warnUntracked: options.warnUntracked,
    cors: options.cors,
    bodyLimit,
  });

  const servesPath = (path: string | undefined) => {
    const { pathname } = new URL(path ?? "/", "http://localhost");
    return pathname === base || pathname.startsWith(`${base}/`);
  };

  /** Answers one request through the fetch handler; never rejects. */
  async function serve(req: NodeRequest, res: ServerResponse, body: unknown) {
    try {
      const request = toFetchRequest(req, body);
      rawRequests.set(request, req);
      await sendFetchResponse(res, await fetchHandler(request));
    } catch (error) {
      console.error("clientdb: request failed", error);
      if (!res.headersSent) res.writeHead(500, { "content-type": "application/json" }).end(JSON.stringify({ error: "internal error" }));
      else res.destroy();
    }
  }

  /** Answers requests under the base path and resolves true; resolves false for any other path. */
  async function handleRequest(req: NodeRequest, res: ServerResponse): Promise<boolean> {
    if (!servesPath(req.originalUrl ?? req.url)) return false;
    await serve(req, res, req.body);
    return true;
  }

  /**
   * Express / Connect middleware: answers requests under the base path, passes the rest to `next` (or
   * answers 404 without one). Mount it before body parsers like `express.json()`; it reads the body itself.
   */
  function middleware(req: NodeRequest, res: ServerResponse, next?: (error?: unknown) => void): void {
    if (servesPath(req.originalUrl ?? req.url)) void serve(req, res, req.body);
    else if (next) next();
    else res.writeHead(404).end();
  }

  function handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): boolean {
    if (new URL(req.url ?? "/", "http://localhost").pathname !== `${base}/live`) return false;
    void upgrade(req, socket, head);
    return true;
  }

  async function upgrade(req: IncomingMessage, socket: Duplex, head: Buffer) {
    socket.on("error", () => {});
    const refuse = (status: string) => {
      socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
    };
    try {
      if (closing) return refuse("503 Service Unavailable");
      const origin = req.headers.origin;
      if (options.cors && origin && new URL(origin).host !== req.headers.host && !originAllowed(options.cors, origin)) return refuse("403 Forbidden");
      if (await engine.servingProblem()) return refuse("503 Service Unavailable");
      const authed = await auth(req);
      if (!authed) return refuse("401 Unauthorized");
      wss.handleUpgrade(req, socket, head, (ws) => session(ws, authed.ctx));
    } catch (error) {
      console.error("clientdb: WebSocket upgrade failed", error);
      refuse("500 Internal Server Error");
    }
  }

  /** Serves `WS {base}/live` on a server you created; leaves other upgrades to the server's other listeners. */
  function attachWebSocket(server: UpgradeServer) {
    server.on("upgrade", (req, socket, head) => {
      if (!handleUpgrade(req, socket, head) && server.listenerCount("upgrade") === 1) socket.destroy();
    });
  }

  /** Fastify plugin: `await app.register(syncServer.fastify)`. Serves the base path, the socket, and closes with the app. */
  async function fastify(instance: FastifyInstanceLike) {
    // Scoped to this plugin: clientdb reads raw bodies, the rest of the app keeps its own parsers.
    instance.removeAllContentTypeParsers();
    instance.addContentTypeParser("*", { parseAs: "buffer", bodyLimit }, (_request, body, done) => {
      done(null, body);
    });
    instance.route({
      method: ["GET", "POST", "OPTIONS"],
      url: `${base}/*`,
      handler: async (request, reply) => {
        reply.hijack();
        // HTTP/2 compatibility requests and responses have the same API the bridge uses.
        await serve(request.raw as IncomingMessage, reply.raw as ServerResponse, request.body);
      },
    });
    attachWebSocket(instance.server);
    instance.addHook("onClose", close);
  }

  /** Closes live sockets (code 1001, so clients reconnect elsewhere) and stops the engine if this server started it. */
  function close(): Promise<void> {
    closing ??= (async () => {
      await Promise.all(
        [...sockets].map(
          (ws) =>
            new Promise<void>((resolve) => {
              const timer = setTimeout(() => ws.terminate(), 1000);
              ws.once("close", () => {
                clearTimeout(timer);
                resolve();
              });
              ws.close(1001, "server shutting down");
            }),
        ),
      );
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      if (startsEngine) await engine.stop();
    })();
    return closing;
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
        send({ t: "hello", viewer: engine.viewerOf(ctx.viewerId) });
        connection = await engine.connect({
          tenantId: ctx.tenantId,
          viewerId: ctx.viewerId,
          clientId: message.clientId,
          since: message.since === null ? null : Number(message.since),
          knownGroups: message.knownGroups,
          clientIds: message.clientIds,
          send: (packet) => send({ t: "packet", packet }),
        });
        for (const queued of pending.splice(0)) if (queued.t === "transactions") void connection.mutate(queued.transactions);
        return;
      }
      if (message.t === "transactions") {
        if (ctx.viewerId === null) {
          send({ t: "error", code: "Forbidden", message: "anonymous sessions are read-only" });
          return;
        }
        if (!connection) pending.push(message);
        else void connection.mutate(message.transactions);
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
    middleware,
    attachWebSocket,
    fastify,
    /** The fetch-standard handler (Hono, Bun): `app.all("/api/sync/*", (context) => syncServer.fetch(context.req.raw))`. */
    fetch: fetchHandler,
    /** Serves the base path and the socket on a Node HTTP server, answering 404 to every other request. */
    attach(server: UpgradeServer & { on(event: "request", listener: (req: IncomingMessage, res: ServerResponse) => void): unknown }) {
      server.on("request", (req, res) => middleware(req, res));
      attachWebSocket(server);
    },
    close,
  };
}
