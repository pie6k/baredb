import { PROTOCOL_VERSION, SCHEMA_HEADER, type ForceSyncRequest, type LoadMode, type PullRequest, type QueryRequest, type RevalidateRequest, type SchemaRegistration, type SyncAction, type WireTransaction } from "@clientdb/core";
import type { SchemaManifest } from "@clientdb/schema";
import { assertSecret, isLoadMode, mintSyncToken, requestToken, resolveSession, verifySyncToken, type Session, type SessionFn, type SyncTokenOptions } from "./auth";
import { assertLoadAllowed, NotAllowedError, RequestError, Unavailable, type SyncEngine } from "./engine";
import { InterestCache } from "./interestCache";

/**
 * Who is making requests. `session(request)` says who is signed in (from your auth library's cookie or a verified
 * token, never the request body), or returns null. With `tokens` alone, requests must carry a sync token minted
 * by another handler with the same secret.
 */
export type SessionOptions<R> =
  | {
      /**
       * The signed-in session: `{ viewer, claims?, readOnly?, tenant?, load?, forceSync? }` with the id of the viewer's row, or
       * null when nobody is signed in. Called on every request (and periodically on live WebSockets).
       */
      readonly session: SessionFn<R>;
      /**
       * Short-lived sync tokens carrying the session (viewer, claims, read-only, tenant): adds `GET …/token`,
       * which answers the signed-in session's token, and accepts those tokens as `Authorization: Bearer …`.
       * Needed when realtime runs on another host.
       */
      readonly tokens?: SyncTokenOptions;
    }
  | { readonly session?: undefined; readonly tokens: SyncTokenOptions };

export type FetchHandlerOptions = SessionOptions<Request> & {
  /** Serve requests without a session as anonymous, read-only sessions that see only `public` rows (default: 401). */
  readonly anonymous?: boolean;
  /** Every session on this route is read-only: it bootstraps, pulls, loads and queries, and its writes are refused (`ReadOnly`). */
  readonly readOnly?: boolean;
  /**
   * Drain the change queue inline (after pushes; before pulls, bootstraps and loads, captured external writes
   * included) so no long-running process is needed. Defaults to true; set false when a background drain
   * (`engine.start()`) runs elsewhere.
   */
  readonly inlineSequencing?: boolean;
  /** Answer browsers on other origins (preflights included). Off by default: same-origin only. */
  readonly cors?: CorsOptions;
  /**
   * Largest request body in bytes (default 16 MiB); bigger ones get 413. A pull carries every write a
   * device made offline, so keep it well above your largest expected backlog.
   */
  readonly bodyLimit?: number;
  /**
   * Called with every request that failed on the server's side: an unexpected error (answered 500), a transient
   * database error (503), or a response stream (bootstrap, pull) that failed after it started. Refusals and invalid
   * requests aren't reported. Without it, failures are logged with `console.error`.
   */
  readonly onError?: (error: unknown, request: Request) => void;
  /**
   * How long a streamed response (a first download, a pull) waits for the device to take its next chunk before it is
   * ended, in ms (default 60,000). Downloads hold no database connection while they wait; this frees the rest.
   */
  readonly downloadIdleTimeoutMs?: number;
};

export interface CorsOptions {
  /** Origins allowed to call the endpoints: `"*"`, one origin, a list, or a function of the `Origin` header. */
  readonly origin: string | readonly string[] | ((origin: string) => boolean);
  /** Allow cookies on cross-origin requests (`credentials: "include"`). Not allowed with `origin: "*"`. Default false. */
  readonly credentials?: boolean;
}

export const DEFAULT_BODY_LIMIT = 16 * 1024 * 1024;

/** Whether `cors` lets a browser page on `origin` call the endpoints. */
export function originAllowed(cors: CorsOptions, origin: string): boolean {
  if (typeof cors.origin === "function") return cors.origin(origin);
  if (typeof cors.origin === "string") return cors.origin === "*" || cors.origin === origin;
  return cors.origin.includes(origin);
}

function corsHeaders(cors: CorsOptions | undefined, request: Request): Record<string, string> {
  const origin = request.headers.get("origin");
  if (!cors || !origin || !originAllowed(cors, origin)) return {};
  if (cors.origin === "*" && !cors.credentials) return { "access-control-allow-origin": "*" };
  return { "access-control-allow-origin": origin, vary: "Origin", ...(cors.credentials ? { "access-control-allow-credentials": "true" } : {}) };
}

class BodyError extends Error {
  constructor(
    readonly status: 400 | 413 | 415,
    message: string,
  ) {
    super(message);
  }
}

/**
 * The request body as JSON, refusing bodies over `limit` bytes before they are buffered. Only
 * `application/json` is read: other pages can send form and text bodies with the viewer's cookies without
 * asking (no CORS preflight), JSON they can't.
 */
async function readJson(request: Request, limit: number): Promise<unknown> {
  const mediaType = request.headers.get("content-type")?.split(";")[0]!.trim().toLowerCase();
  if (mediaType !== "application/json") throw new BodyError(415, "content-type must be application/json");
  const tooLarge = () => new BodyError(413, `request body is larger than ${limit} bytes`);
  if (Number(request.headers.get("content-length")) > limit) throw tooLarge();
  if (!request.body) throw new BodyError(400, "request body is required");
  const reader = request.body.getReader();
  const decoder = new TextDecoder();
  let size = 0;
  let text = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel().catch(() => {});
      throw tooLarge();
    }
    text += decoder.decode(value, { stream: true });
  }
  text += decoder.decode();
  try {
    return JSON.parse(text);
  } catch {
    throw new BodyError(400, "request body is not valid JSON");
  }
}

const isProduction = () => (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env?.NODE_ENV === "production";

/** Why `anonymous` and the rules disagree (public rows nobody signed out can reach, or anonymous sessions that see nothing), or null. */
export function anonymousMismatch(usesPublic: boolean, anonymous: boolean): string | null {
  if (usesPublic && !anonymous) {
    return "clientdb: some read rules use $.public, but this handler answers signed-out requests with 401, so nobody signed out sees those rows. Pass `anonymous: true` to serve them.";
  }
  if (!usesPublic && anonymous) {
    return "clientdb: `anonymous: true` serves signed-out requests, but no read rule uses $.public, so they see nothing. Add $.public to the rules of public rows, or drop `anonymous`.";
  }
  return null;
}

/** Body of `POST …/pull`. `transactions` lets a client push and pull in one round trip. */
export type PullRequestBody = PullRequest;

/** Body of `POST …/partial`: the load keys a client read in one tick. */
export interface PartialRequestBody {
  /** The asking client: a server with its socket open closes that socket when this request's session differs. */
  readonly clientId?: string;
  readonly loads: readonly { readonly model: string; readonly field: string | null; readonly key: string | null }[];
}

export interface PushRequestBody {
  readonly clientId: string;
  readonly transactions: readonly WireTransaction[];
}

/** A load mode from a query parameter or body: absent means `"schema"`; null when it names none. */
function loadParameter(value: unknown): LoadMode | null {
  if (value === null || value === undefined) return "schema";
  return isLoadMode(value) ? value : null;
}

/** An answer's rows, keeping only models the client's schema shares with the server (a deploy between its requests). */
function sharedRows<T>(answer: T, shared: ReadonlySet<string> | null): T {
  if (!shared) return answer;
  const keep = (actions: readonly SyncAction[]) => actions.filter((action) => !("model" in action) || shared.has(action.model));
  const result = answer as { actions?: readonly SyncAction[]; items?: readonly ({ actions: readonly SyncAction[] } | { same: true })[] };
  return {
    ...answer,
    ...(result.actions ? { actions: keep(result.actions) } : {}),
    ...(result.items ? { items: result.items.map((item) => ("actions" in item ? { ...item, actions: keep(item.actions) } : item)) } : {}),
  };
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });

/** How long a streamed response may wait for the device to take its next chunk before it is ended (see `downloadIdleTimeoutMs`). */
export const DEFAULT_DOWNLOAD_IDLE_TIMEOUT_MS = 60_000;

function ndjson(iterator: AsyncIterator<unknown> | Iterator<unknown>, failed: (error: unknown) => void = () => {}, idleTimeoutMs = DEFAULT_DOWNLOAD_IDLE_TIMEOUT_MS): Response {
  const encoder = new TextEncoder();
  let idle: ReturnType<typeof setTimeout> | undefined;
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      clearTimeout(idle);
      try {
        const { value, done } = await iterator.next();
        if (done) return controller.close();
        controller.enqueue(encoder.encode(`${JSON.stringify(value)}\n`));
        // A device that takes nothing more for this long is gone (or stuck): end the stream, so what it holds is freed.
        idle = setTimeout(() => {
          controller.error(new Error(`the device took nothing for ${idleTimeoutMs} ms`));
          void iterator.return?.();
        }, idleTimeoutMs);
        (idle as { unref?: () => void }).unref?.();
      } catch (error) {
        failed(error);
        controller.error(error);
      }
    },
    async cancel() {
      clearTimeout(idle);
      await iterator.return?.();
    },
  });
  return new Response(stream, { headers: { "content-type": "application/x-ndjson", "cache-control": "no-store" } });
}

/**
 * Fetch-standard (`Request` → `Response`) sync endpoints, usable from any runtime that speaks the Fetch
 * API (Next.js route handlers, Node, Bun, Deno with a Postgres driver). Routes by the last path segment:
 * - `GET  …/bootstrap`: NDJSON bootstrap (`?load=lazy`: only `meta` and `end`; `?load=all`: every model; `?planHash=`:
 *   the plan the client has, `meta` carries the plan when it differs).
 * - `POST …/pull`: NDJSON catch-up from `since` (optionally pushing `transactions` first).
 * - `POST …/push`: apply transactions (idempotent), JSON results.
 * - `GET  …/partial?model=&field=&key=`: JSON `{ actions, covered, stamp, tokens, planHash }` for a lazy load (`field`
 *   one of the model's load keys).
 * - `POST …/partial` with `{ loads: [{ model, field, key }] }`: the same for many loads at once.
 * - `POST …/query` with `{ model, where, orderBy, limit, after }`: one page of a server query, JSON
 *   `{ actions, covered, stamp, tokens, planHash, ids, cursor }`; 403/400 `{ t: "error", code, message }` outside the model's `query` rules.
 * - `POST …/revalidate` with `{ items, digests?, planHash? }`: the items' rows as of now (see `SyncEngine.revalidate`),
 *   JSON `{ stamp, syncId, tokens, planHash, plan?, items }`.
 * - `POST …/force-sync` with `{ model, ids }`: revalidates those rows (see `SyncEngine.forceSync`), JSON
 *   `{ actions, covered, stamp, tokens, planHash, missing }`.
 * - `POST …/schema` with `{ models }`: records the manifest of a schema id the server answered `SchemaUnknown`, JSON `{ schema }`.
 *
 * Every request but `/token` and `/schema` names the client's schema id in `ClientDB-Schema`: 409 `ProtocolMismatch`
 * without it, 412 `SchemaUnknown` when the server has no manifest for it.
 * A session that may not do what a request asks (`SyncSession.load`, `SyncSession.forceSync`) is answered 403
 * `{ t: "error", code: "NotAllowed", permission, message }`.
 * - `GET  …/token` (with `tokens`): a short-lived sync token carrying the signed-in session.
 */
/** Internal to `createSyncServer`: told the session each request from a client resolved (its open socket compares). */
export interface FetchHandlerHooks {
  requestSession?(clientId: string, session: Session): void;
}

export function createFetchHandler(engine: SyncEngine, options: FetchHandlerOptions, hooks: FetchHandlerHooks = {}): (request: Request) => Promise<Response> {
  if (options.tokens) assertSecret(options.tokens.secret, "createFetchHandler({ tokens })");
  const inline = options.inlineSequencing !== false;
  const anonymous = options.anonymous === true;
  const mismatch = isProduction() ? null : anonymousMismatch(engine.compiled.usesPublic, anonymous);
  if (mismatch) console.warn(mismatch);
  const readOnly = options.readOnly === true;
  const resolve = async (request: Request, route: string): Promise<Session | null> => {
    // A token is never traded for a new one: `/token` always asks `session()`.
    const token = options.tokens && route !== "token" ? requestToken(request) : null;
    if (token && options.tokens) {
      const verified = await verifySyncToken(token, options.tokens.secret);
      if (verified && (verified.session.viewer !== null || anonymous)) return readOnly ? { ...verified.session, readOnly } : verified.session;
    }
    return resolveSession(options.session ? await options.session(request) : null, { anonymous, readOnly, claims: engine.permissions.claims });
  };
  const bodyLimit = options.bodyLimit ?? DEFAULT_BODY_LIMIT;
  if (options.cors?.origin === "*" && options.cors.credentials) throw new Error('clientdb: cors.credentials needs explicit origins, not origin: "*"');

  const interests = new InterestCache();
  const report = (error: unknown, request: Request, logged: string) => {
    if (!options.onError) return console.error(logged, error);
    try {
      options.onError(error, request);
    } catch (thrown) {
      console.error("clientdb: onError threw", thrown);
    }
  };
  const seen = (body: unknown, session: Session) => {
    const clientId = (body as { clientId?: unknown } | null)?.clientId;
    if (typeof clientId === "string" && hooks.requestSession) hooks.requestSession(clientId, session);
  };

  const handle = async (request: Request): Promise<Response> => {
    const problem = await engine.servingProblem();
    if (problem) return json({ t: "error", code: "NotMigrated", message: problem }, 503);
    const url = new URL(request.url);
    const route = url.pathname.split("/").filter(Boolean).pop() ?? "";
    const session = await resolve(request, route);
    if (!session) return json({ t: "error", code: "Unauthorized", message: "no signed-in session" }, 401);
    if (route === "token" && request.method === "GET" && options.tokens) return json(await mintSyncToken(session, options.tokens));
    if (route === "schema" && request.method === "POST") {
      const body = (await readJson(request, bodyLimit)) as SchemaRegistration;
      return json({ schema: await engine.registerSchema(body?.models) });
    }
    const schemaId = request.headers.get(SCHEMA_HEADER);
    if (!schemaId) return json({ t: "error", code: "ProtocolMismatch", message: `server speaks protocol ${PROTOCOL_VERSION}, whose requests name their schema in ClientDB-Schema` }, 409);
    const manifest: SchemaManifest | null = await engine.resolveSchema(schemaId);
    if (!manifest) return json({ t: "error", code: "SchemaUnknown", message: `schema ${schemaId} is unknown here: POST its manifest to /schema, then retry` }, 412);
    const shared = engine.sharedModels(manifest);
    if (route === "bootstrap" && request.method === "GET") {
      const models = url.searchParams.get("models");
      const load = loadParameter(url.searchParams.get("load"));
      if (!load) return json({ t: "error", code: "Validation", message: 'load must be "lazy", "schema" or "all"' }, 400);
      assertLoadAllowed(session, load);
      const bootstrap = engine.bootstrap(session, {
        models: models ? models.split(",") : undefined,
        manifest,
        load,
        planHash: url.searchParams.get("planHash"),
        sequenceInline: inline,
      });
      return ndjson(bootstrap[Symbol.asyncIterator](), (error) => report(error, request, "clientdb: bootstrap stream failed"), options.downloadIdleTimeoutMs);
    }
    if (route === "pull" && request.method === "POST") {
      const body = (await readJson(request, bodyLimit)) as PullRequestBody;
      if (!body?.clientId || body.since === undefined || body.since === null) return json({ error: "clientId and since are required" }, 400);
      if (body.protocol !== PROTOCOL_VERSION) return json({ t: "error", code: "ProtocolMismatch", message: `server speaks protocol ${PROTOCOL_VERSION}` }, 409);
      seen(body, session);
      const load = loadParameter(body.load ?? null);
      if (!load) return json({ t: "error", code: "Validation", message: 'load must be "lazy", "schema" or "all"' }, 400);
      assertLoadAllowed(session, load);
      const interest = interests.resolve(`${session.tenant}\0${session.viewer ?? ""}\0${body.clientId}`, body);
      if (interest === "unknown") return ndjson([{ t: "interestUnknown" }].values());
      return ndjson(
        engine
          .pull({
            session,
            load,
            clientId: body.clientId,
            since: String(body.since),
            knownTokens: Array.isArray(body.knownTokens) ? body.knownTokens : [],
            planHash: typeof body.planHash === "string" ? body.planHash : null,
            clientIds: body.clientIds,
            interest,
            manifest,
            replays: Array.isArray(body.replays) ? body.replays : undefined,
            pending: body.pending,
            transactions: body.transactions,
            sequenceInline: inline,
          })
          [Symbol.asyncIterator](),
        (error) => report(error, request, "clientdb: pull stream failed"),
        options.downloadIdleTimeoutMs,
      );
    }
    if (route === "push" && request.method === "POST") {
      const body = (await readJson(request, bodyLimit)) as PushRequestBody;
      if (!body?.clientId || !Array.isArray(body.transactions)) return json({ error: "clientId and transactions are required" }, 400);
      seen(body, session);
      const results = await engine.push({ session, clientId: body.clientId, transactions: body.transactions, manifest, sequenceInline: inline });
      return json({ results });
    }
    if (route === "partial" && request.method === "GET") {
      const field = url.searchParams.get("field") || null;
      const load = { model: url.searchParams.get("model") ?? "", field, key: field === null ? null : url.searchParams.get("key") };
      return json(sharedRows(await engine.partialMany(session, [load], { sequenceInline: inline }), shared));
    }
    if (route === "partial" && request.method === "POST") {
      const body = (await readJson(request, bodyLimit)) as PartialRequestBody;
      if (!Array.isArray(body?.loads) || body.loads.length > 1000) return json({ error: "loads (at most 1000) are required" }, 400);
      seen(body, session);
      const loads = body.loads.map((load) => ({ model: String(load.model), field: load.field ?? null, key: load.field == null ? null : load.key }));
      return json(sharedRows(await engine.partialMany(session, loads, { sequenceInline: inline }), shared));
    }
    if (route === "query" && request.method === "POST") {
      const body = (await readJson(request, bodyLimit)) as QueryRequest;
      return json(sharedRows(await engine.query(session, body, { sequenceInline: inline }), shared));
    }
    if (route === "revalidate" && request.method === "POST") {
      const body = (await readJson(request, bodyLimit)) as RevalidateRequest;
      if (!Array.isArray(body?.items)) return json({ t: "error", code: "Validation", message: "items are required" }, 400);
      seen(body, session);
      return json(sharedRows(await engine.revalidate(session, body, { sequenceInline: inline }), shared));
    }
    if (route === "force-sync" && request.method === "POST") {
      const body = (await readJson(request, bodyLimit)) as ForceSyncRequest;
      seen(body, session);
      return json(sharedRows(await engine.forceSync(session, body, { sequenceInline: inline }), shared));
    }
    return json({ error: "not found" }, 404);
  };

  return async (request) => {
    const cors = corsHeaders(options.cors, request);
    if (request.method === "OPTIONS") {
      const preflight: Record<string, string> = cors["access-control-allow-origin"]
        ? {
            "access-control-allow-methods": "GET, POST",
            "access-control-allow-headers": request.headers.get("access-control-request-headers") ?? `authorization, content-type, ${SCHEMA_HEADER}`,
            "access-control-max-age": "7200",
          }
        : {};
      return new Response(null, { status: 204, headers: { ...cors, ...preflight } });
    }
    let response: Response;
    try {
      response = await handle(request);
    } catch (error) {
      if (error instanceof BodyError) response = json({ error: error.message }, error.status);
      else if (error instanceof RequestError) response = json({ t: "error", code: error.code, message: error.message }, error.code === "Forbidden" ? 403 : 400);
      else if (error instanceof NotAllowedError) response = json({ t: "error", code: "NotAllowed", permission: error.permission, message: error.message }, 403);
      else if (error instanceof Unavailable) {
        report(error, request, "clientdb: request failed on a transient database error");
        response = json({ t: "error", code: "Unavailable", message: error.message }, 503);
      } else {
        report(error, request, "clientdb: request failed");
        // Database errors name tables and constraints; outside development, clients only learn that it failed.
        response = json({ error: isProduction() ? "internal error" : (error as Error).message }, 500);
      }
    }
    for (const [name, value] of Object.entries(cors)) response.headers.set(name, value);
    return response;
  };
}
