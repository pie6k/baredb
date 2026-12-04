import type { IncomingMessage, ServerResponse } from "node:http";
import type { Http2ServerRequest, Http2ServerResponse } from "node:http2";
import { Readable, type Duplex } from "node:stream";
import { WebSocketServer, type WebSocket } from "ws";
import { CLOSE_CODES, PROTOCOL_VERSION, type ClientMessage, type ErrorCode, type ErrorMessage, type ServerMessage, type SessionPermission, type SyncPacket } from "@clientdb/core";
import type { SchemaManifest } from "@clientdb/schema";
import { loadRefusal, NotAllowedError, ResetRequired, RevalidateRequired, type Connection, type ConnectOptions, type SyncEngine } from "./engine";
import { assertSecret, DEFAULT_TOKEN_TTL_SECONDS, isLoadMode, requestToken, resolveSession, sameClaims, verifySyncToken, type Session } from "./auth";
import { createFetchHandler, DEFAULT_BODY_LIMIT, originAllowed, type CorsOptions, type SessionOptions } from "./fetch";

export interface AuthRequest {
  readonly headers: IncomingMessage["headers"];
  readonly url: URL;
  /**
   * The Node request, with whatever your middleware added to it (e.g. `req.session`). Absent on
   * `syncServer.fetch`. WebSocket upgrades skip Express and Fastify middleware, so prefer the headers.
   */
  readonly raw?: IncomingMessage;
}

/**
 * `session(request)` says who is connecting (browsers can't set WebSocket headers, so tokens arrive as `?token=`
 * there; `requestToken(request)` reads both, and `verifyJwt` does it for you). With `tokens` alone, clients
 * connect with sync tokens minted by your app's handler (same `tokens.secret`), which carry the whole session.
 */
export type SyncServerOptions = SessionOptions<AuthRequest> & {
  /** Serve requests without a session as anonymous, read-only sessions (default: 401). */
  readonly anonymous?: boolean;
  /** Every session on this server is read-only: it reads, and its writes are refused (`ReadOnly`). */
  readonly readOnly?: boolean;
  /**
   * Start the engine's sequencer and log fanout (`engine.start()`), which live connections need. Default
   * true (and `close()` stops it again); pass false when you start and stop the engine yourself.
   */
  readonly start?: boolean;
  /** Where the endpoints and `/live` are served (default `"/api/sync"`, the client's default `url`). */
  readonly basePath?: string;
  /** Drain inline after pushes and before pulls, bootstraps and loads (default true; safe alongside a background drain). */
  readonly inlineSequencing?: boolean;
  /**
   * Answer browsers on other origins. Also refuses WebSockets from origins it doesn't allow. Without it, a page on
   * another origin may open a WebSocket only with a sync token, never on the viewer's cookies.
   */
  readonly cors?: CorsOptions;
  /** Largest request body and WebSocket message in bytes (default 16 MiB). */
  readonly bodyLimit?: number;
  /**
   * Called with every request that failed on the server's side (see `FetchHandlerOptions.onError`), and with
   * WebSocket upgrades and live connections that failed. Without it, failures are logged with `console.error`.
   */
  readonly onError?: (error: unknown, request: { readonly method: string; readonly url: string }) => void;
  /** See `FetchHandlerOptions.downloadIdleTimeoutMs` (default 60,000). */
  readonly downloadIdleTimeoutMs?: number;
};

/** A live socket's session, and when the sync token it came from expires (null: from `session()`). */
interface LiveSession {
  readonly session: Session;
  readonly expiresAt: number | null;
  /** The socket presented a sync token, a credential pages on other sites can't attach for the viewer. */
  readonly fromToken: boolean;
}

const packetMessages = new WeakMap<SyncPacket, string>();

/** A packet's socket message, serialized once however many sockets receive the same packet. */
const actionJson = new WeakMap<object, string>();
const ACTIONS = "\u0000actions\u0000";

/** A packet as a socket message; actions shared between recipients are serialized once. */
function packetMessage(packet: SyncPacket): string {
  let message = packetMessages.get(packet);
  if (message === undefined) {
    const actions = packet.actions.map((action) => {
      let json = actionJson.get(action);
      if (json === undefined) actionJson.set(action, (json = JSON.stringify(action)));
      return json;
    });
    message = JSON.stringify({ type: "packet", packet: { ...packet, actions: ACTIONS } }).replace(JSON.stringify(ACTIONS), `[${actions.join(",")}]`);
    packetMessages.set(packet, message);
  }
  return message;
}

const packetFrames = new WeakMap<SyncPacket, Buffer>();

/** A packet's socket message as UTF-8 bytes, encoded once however many sockets receive the same packet. */
function packetFrame(packet: SyncPacket): Buffer {
  let frame = packetFrames.get(packet);
  if (!frame) packetFrames.set(packet, (frame = Buffer.from(packetMessage(packet))));
  return frame;
}

/** Whether a WebSocket upgrade's `Origin` names the host it was sent to (an opaque `null` origin never does). */
/** Whether two sessions give the same access: one viewer and tenant, the same claims and read-only flag. */
function sameSession(a: Session, b: Session): boolean {
  return a.viewer === b.viewer && a.tenant === b.tenant && a.readOnly === b.readOnly && sameClaims(a.claims, b.claims);
}

function sameOrigin(origin: string, host: string | undefined): boolean {
  try {
    return new URL(origin).host === host;
  } catch {
    return false;
  }
}

export type { ClientMessage, ServerMessage };

/** The client messages of this protocol version; any other is answered `ProtocolMismatch`. */
const CLIENT_MESSAGES: ReadonlySet<unknown> = new Set<ClientMessage["type"]>(["hello", "transactions", "token", "sync", "interest"]);

type QueuedMessage = Extract<ClientMessage, { readonly type: "transactions" | "sync" | "interest" }>;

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
  setErrorHandler(handler: (error: Error & { readonly statusCode?: number }, request: unknown, reply: { code(status: number): { send(body: unknown): unknown } }) => unknown): unknown;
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
      // Both listeners go once either fires: a slow socket waits many times, and listeners must not pile up.
      await new Promise<void>((resolve) => {
        const resume = () => {
          res.off("drain", resume);
          res.off("close", resume);
          resolve();
        };
        res.on("drain", resume);
        res.on("close", resume);
      });
    }
  }
  res.end();
}

/**
 * HTTP + WebSocket front for a `SyncEngine` on Node:
 * - `{base}/bootstrap`, `/pull`, `/partial`, `/query`, `/revalidate`, `/force-sync`, `/schema` (and `/token`): the fetch handler's endpoints.
 * - `WS  {base}/live`: hello (resume point), then packets down and transactions up.
 *
 * Plug it in with `attach(server)` (node:http), `middleware` (Express, Connect), `fastify` (a Fastify
 * plugin) or `fetch` (Hono, Bun); `attachWebSocket(server)` adds the socket to a server you created.
 */
export function createSyncServer(engine: SyncEngine, options: SyncServerOptions) {
  if (options.tokens) assertSecret(options.tokens.secret, "createSyncServer({ tokens })");
  const base = (options.basePath ?? "/api/sync").replace(/\/$/, "");
  const bodyLimit = options.bodyLimit ?? DEFAULT_BODY_LIMIT;
  const startsEngine = options.start !== false;
  if (startsEngine) void engine.start().catch((error: Error) => console.error("clientdb: engine.start() failed", error));
  const wss = new WebSocketServer({ noServer: true, maxPayload: bodyLimit });
  const sockets = new Set<WebSocket>();
  const rawRequests = new WeakMap<Request, IncomingMessage>();
  let closing: Promise<void> | null = null;

  const anonymous = options.anonymous === true;
  const readOnly = options.readOnly === true;
  /** How often a live socket's session is checked again: the sync token lifetime. */
  const checkEveryMs = (options.tokens?.ttlSeconds ?? DEFAULT_TOKEN_TTL_SECONDS) * 1000;

  async function tokenSession(token: string): Promise<LiveSession | null> {
    if (!options.tokens) return null;
    const verified = await verifySyncToken(token, options.tokens.secret);
    if (!verified || (verified.session.viewer === null && !anonymous)) return null;
    return { session: readOnly ? { ...verified.session, readOnly } : verified.session, expiresAt: verified.expiresAt, fromToken: true };
  }

  async function callbackSession(request: AuthRequest): Promise<Session | null> {
    return resolveSession(options.session ? await options.session(request) : null, { anonymous, readOnly, claims: engine.permissions.claims });
  }

  async function authenticate(request: AuthRequest): Promise<LiveSession | null> {
    const token = options.tokens ? requestToken(request) : null;
    const fromToken = token ? await tokenSession(token) : null;
    if (fromToken) return fromToken;
    const session = await callbackSession(request);
    return session ? { session, expiresAt: null, fromToken: false } : null;
  }

  const sessionOptions: SessionOptions<Request> = options.session
    ? {
        session: (request) => {
          return options.session!({ headers: Object.fromEntries(request.headers) as IncomingMessage["headers"], url: new URL(request.url), raw: rawRequests.get(request) });
        },
        tokens: options.tokens,
      }
    : { tokens: options.tokens! };
  /** Open sockets by client id, each told the session that client's HTTP requests resolve. */
  const socketsByClient = new Map<string, Set<(session: Session) => void>>();
  const fetchHandler = createFetchHandler(
    engine,
    {
      ...sessionOptions,
      anonymous: options.anonymous,
      readOnly: options.readOnly,
      inlineSequencing: options.inlineSequencing,
      cors: options.cors,
      bodyLimit,
      onError: options.onError,
      downloadIdleTimeoutMs: options.downloadIdleTimeoutMs,
    },
    {
      requestSession: (clientId, session) => {
        for (const compare of socketsByClient.get(clientId) ?? []) compare(session);
      },
    },
  );

  const servesPath = (path: string | undefined) => {
    const { pathname } = new URL(path ?? "/", "http://localhost");
    return pathname === base || pathname.startsWith(`${base}/`);
  };

  const report = (error: unknown, request: { readonly method?: string; readonly url?: string | URL }, logged: string) => {
    if (!options.onError) return console.error(logged, error);
    try {
      options.onError(error, { method: request.method ?? "GET", url: String(request.url ?? "") });
    } catch (thrown) {
      console.error("clientdb: onError threw", thrown);
    }
  };

  /** Answers one request through the fetch handler; never rejects. */
  async function serve(req: NodeRequest, res: ServerResponse, body: unknown) {
    try {
      const request = toFetchRequest(req, body);
      rawRequests.set(request, req);
      await sendFetchResponse(res, await fetchHandler(request));
    } catch (error) {
      report(error, req, "clientdb: request failed");
      if (!res.headersSent) res.writeHead(500, { "content-type": "application/json" }).end(JSON.stringify({ type: "error", code: "Internal", message: "internal error" } satisfies ErrorMessage));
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
    // The same error body as every HTTP answer; browsers can't read it, native clients can.
    const refuse = (status: string, code: ErrorCode, message: string) => {
      const body = JSON.stringify({ type: "error", code, message } satisfies ErrorMessage);
      socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
    };
    try {
      if (closing) return refuse("503 Service Unavailable", "Unavailable", "the server is shutting down");
      const origin = req.headers.origin;
      const crossOrigin = origin !== undefined && !sameOrigin(origin, req.headers.host);
      if (crossOrigin && options.cors && !originAllowed(options.cors, origin)) return refuse("403 Forbidden", "Forbidden", `origin ${origin} is not allowed`);
      const problem = await engine.servingProblem();
      if (problem) return refuse("503 Service Unavailable", "NotMigrated", problem);
      const request: AuthRequest = { headers: req.headers, url: new URL(req.url ?? "/", "http://localhost"), raw: req };
      const live = await authenticate(request);
      if (!live) return refuse("401 Unauthorized", "Unauthorized", "no signed-in session");
      // Browsers attach cookies to WebSockets that any site opens, without a preflight.
      if (crossOrigin && !options.cors && !live.fromToken) return refuse("403 Forbidden", "Forbidden", "a WebSocket from another origin needs a sync token or an origin that cors allows");
      wss.handleUpgrade(req, socket, head, (ws) => serveSocket(ws, live, request));
    } catch (error) {
      report(error, req, "clientdb: WebSocket upgrade failed");
      refuse("500 Internal Server Error", "Internal", "internal error");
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
    // Fastify's own refusals (a body over the limit, a malformed request) in the protocol's error shape.
    instance.setErrorHandler((error, _request, reply) => {
      const status = error.statusCode && error.statusCode >= 400 && error.statusCode < 500 ? error.statusCode : 500;
      const body: ErrorMessage = status === 500 ? { type: "error", code: "Internal", message: "internal error" } : { type: "error", code: "BadRequest", message: error.message };
      return reply.code(status).send(body);
    });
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
              ws.close(CLOSE_CODES.goingAway, "server shutting down");
            }),
        ),
      );
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      if (startsEngine) await engine.stop();
    })();
    return closing;
  }

  /**
   * One live socket. Its session is checked again while it is open: a token socket must send a renewed token
   * (`{ type: "token" }`) before its token expires, a socket authenticated by `session()` is re-checked with its
   * upgrade request every token lifetime. Changed claims or read-only flag reach the client as `session` and a
   * tokens delta; a session that ended (or became another viewer's) closes the socket with code 4401.
   */
  function serveSocket(ws: WebSocket, live: LiveSession, request: AuthRequest) {
    sockets.add(ws);
    let current = live.session;
    let connection: Connection | null = null;
    let checkTimer: ReturnType<typeof setTimeout> | null = null;
    let checking: Promise<void> = Promise.resolve();
    /** Messages that arrived before the connection was ready, in order. */
    const pending: QueuedMessage[] = [];
    const send = (message: ServerMessage) => {
      if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(message));
    };
    /** Sends the error, then closes with its close code: the client decides by the code. */
    const fail = (code: ErrorCode, message: string, closeCode: number, permission?: SessionPermission) => {
      send({ type: "error", code, message, ...(permission ? { permission } : {}) });
      ws.close(closeCode, code);
    };
    const alive = setInterval(() => ws.ping(), 25_000);
    const handle = (open: Connection, message: QueuedMessage) => {
      if (message.type === "transactions") {
        void open.mutate(message.transactions);
        return;
      }
      if (message.type === "interest") {
        void open.addInterest(message.add, message.replay);
        return;
      }
      open.barrier().then(
        (syncId) => send({ type: "synced", id: message.id, syncId }),
        (error: Error) => report(error, { method: "GET", url: request.url }, "clientdb: sync barrier failed"),
      );
    };

    const end = (message: string) => fail("Unauthorized", message, CLOSE_CODES.unauthorized);

    /** The session may not load as the client asked: the client stops instead of reconnecting. */
    const refuse = (error: NotAllowedError) => fail("NotAllowed", error.message, CLOSE_CODES.notAllowed, error.permission);

    const apply = async (next: Session | null) => {
      if (ws.readyState !== ws.OPEN) return;
      if (!next) return end("the session ended");
      if (next.viewer !== current.viewer || next.tenant !== current.tenant) return end("the session now belongs to another viewer");
      const refusal = connection ? loadRefusal(next, connection.load) : null;
      if (refusal) return refuse(refusal);
      const changed = next.readOnly !== current.readOnly || !sameClaims(next.claims, current.claims);
      current = next;
      if (!changed) return;
      send({ type: "session", ...engine.sessionState(next) });
      if (connection) await engine.updateSession(connection, next);
    };

    const schedule = (expiresAt: number | null) => {
      if (checkTimer) clearTimeout(checkTimer);
      checkTimer =
        expiresAt === null
          ? setTimeout(() => {
              checking = checking.then(async () => apply(await callbackSession(request))).catch((error: Error) => report(error, { method: "GET", url: request.url }, "clientdb: session check failed"));
              void checking.then(() => schedule(null));
            }, checkEveryMs)
          : setTimeout(() => end("the sync token expired"), Math.max(0, expiresAt - Date.now()));
    };
    if (live.expiresAt !== null || options.session) schedule(live.expiresAt);

    // Outside the message handler: callbacks the connection keeps must not keep the hello (its token and interest lists).
    const transport: Pick<ConnectOptions, "send" | "sendReplay" | "abort"> = {
      send: (packet) => {
        if (ws.readyState === ws.OPEN) ws.send(packetFrame(packet), { binary: false });
      },
      sendReplay: (result) => send({ type: "replay", ...result }),
      abort: () => ws.close(CLOSE_CODES.serverError, "server error, reconnect"),
    };

    ws.on("message", async (raw) => {
      let message: ClientMessage;
      try {
        message = JSON.parse(String(raw)) as ClientMessage;
      } catch {
        send({ type: "error", code: "BadRequest", message: "invalid JSON" });
        return;
      }
      if (typeof message !== "object" || message === null || !CLIENT_MESSAGES.has((message as { type?: unknown }).type)) {
        return fail(
          "ProtocolMismatch",
          `server speaks protocol ${PROTOCOL_VERSION}, which has no ${JSON.stringify((message as { type?: unknown } | null)?.type)} message: reload the app`,
          CLOSE_CODES.protocolMismatch,
        );
      }
      if (message.type === "hello") {
        if (connection) return;
        if (message.protocol !== PROTOCOL_VERSION) {
          return fail(
            "ProtocolMismatch",
            `server speaks protocol ${PROTOCOL_VERSION}, the hello speaks ${JSON.stringify(message.protocol)}: reload the app`,
            CLOSE_CODES.protocolMismatch,
          );
        }
        if (typeof message.schema !== "string" || typeof message.clientId !== "string" || !message.clientId) {
          return fail("ProtocolMismatch", "a hello names its schema and clientId", CLOSE_CODES.protocolMismatch);
        }
        let manifest: SchemaManifest | null;
        try {
          manifest = await engine.resolveSchema(message.schema);
        } catch (error) {
          report(error, { method: "GET", url: request.url }, "clientdb: resolving a socket's schema failed");
          ws.close(CLOSE_CODES.serverError, "server error, reconnect");
          return;
        }
        if (connection) return;
        if (!manifest) return fail("SchemaUnknown", `schema ${message.schema} is unknown here: POST its manifest to /schema, then reconnect`, CLOSE_CODES.schemaUnknown);
        send({ type: "hello", ...engine.serverState(current, manifest, bodyLimit) });
        try {
          connection = await engine.connect({
            session: current,
            load: isLoadMode(message.load) ? message.load : "schema",
            clientId: message.clientId,
            since: message.sinceSyncId,
            knownTokens: Array.isArray(message.knownTokens) ? message.knownTokens : [],
            planHash: typeof message.planHash === "string" ? message.planHash : null,
            clientIds: message.clientIds,
            interest: Array.isArray(message.interest) ? message.interest : undefined,
            manifest,
            ...transport,
          });
        } catch (error) {
          if (error instanceof ResetRequired || error instanceof RevalidateRequired) {
            send({ type: error instanceof ResetRequired ? "reset" : "revalidate", reason: error.reason });
            ws.close(CLOSE_CODES.startOver, error instanceof ResetRequired ? "reset" : "revalidate");
            return;
          }
          if (error instanceof NotAllowedError) return refuse(error);
          report(error, { method: "GET", url: request.url }, "clientdb: connecting a socket failed");
          ws.close(CLOSE_CODES.serverError, "server error, reconnect");
          return;
        }
        if (connection.session !== current) {
          const refusal = loadRefusal(current, connection.load);
          if (refusal) return refuse(refusal);
          await engine.updateSession(connection, current);
        }
        // The client's requests resolve their session from its current credentials, this socket's from those it opened
        // with (a cookie switched since): when they differ, nothing more is routed here, and the client reconnects.
        const clientId = message.clientId;
        const compare = (session: Session) => {
          if (sameSession(session, current)) return;
          connection?.close();
          ws.close(CLOSE_CODES.sessionChanged, "session changed, reconnect");
        };
        let compares = socketsByClient.get(clientId);
        if (!compares) socketsByClient.set(clientId, (compares = new Set()));
        compares.add(compare);
        ws.once("close", () => {
          compares.delete(compare);
          if (!compares.size && socketsByClient.get(clientId) === compares) socketsByClient.delete(clientId);
        });
        for (const queued of pending.splice(0)) handle(connection, queued);
        return;
      }
      if (message.type === "token") {
        if (live.expiresAt === null) return;
        checking = checking.then(async () => {
          const renewed = typeof message.token === "string" ? await tokenSession(message.token) : null;
          if (!renewed) return end("invalid sync token");
          await apply(renewed.session);
          if (ws.readyState === ws.OPEN) schedule(renewed.expiresAt);
        });
        return;
      }
      if (message.type === "transactions" || message.type === "sync" || message.type === "interest") {
        if (message.type === "sync" && typeof message.id !== "string") {
          send({ type: "error", code: "BadRequest", message: "sync needs an id" });
          return;
        }
        if (message.type === "interest" && (!Array.isArray(message.add) || message.add.some((address) => typeof address !== "string"))) {
          send({ type: "error", code: "BadRequest", message: "interest needs a list of addresses" });
          return;
        }
        if (!connection) pending.push(message);
        else handle(connection, message);
      }
    });
    ws.on("close", () => {
      clearInterval(alive);
      if (checkTimer) clearTimeout(checkTimer);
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
