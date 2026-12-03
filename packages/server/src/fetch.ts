import { InterestError, InterestMatcher, PROTOCOL_VERSION, type ForceSyncRequest, type Interest, type LoadMode, type QueryRequest, type WireTransaction } from "@clientdb/core";
import { assertSecret, isLoadMode, mintSyncToken, requestToken, resolveSession, verifySyncToken, type Session, type SessionFn, type SyncTokenOptions } from "./auth";
import { assertLoadAllowed, NotAllowedError, RequestError, Unavailable, type SyncEngine } from "./engine";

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
   * Sequence inline (after pushes; before pulls, bootstraps and lazy loads, captured external writes
   * included) so no long-running process is needed. Defaults to true; set false when a background sequencer
   * (`engine.start()`) runs elsewhere.
   */
  readonly inlineSequencing?: boolean;
  /**
   * On the first request, warn (`console.warn`) about rows written outside clientdb that clients never
   * receive (`engine.untracked()`) and model tables without capture triggers (`engine.uncaptured()`).
   * Default: on unless `NODE_ENV` is `production`.
   */
  readonly warnUntracked?: boolean;
  /** Answer browsers on other origins (preflights included). Off by default: same-origin only. */
  readonly cors?: CorsOptions;
  /**
   * Largest request body in bytes (default 16 MiB); bigger ones get 413. A pull carries every write a
   * device made offline, so keep it well above your largest expected backlog.
   */
  readonly bodyLimit?: number;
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

/** One-line warning per model with untracked rows, or null when everything is tracked. */
function untrackedWarning(untracked: readonly { model: string; rows: number }[]): string | null {
  if (untracked.length === 0) return null;
  const list = untracked.map(({ model, rows }) => `${rows} ${model} row${rows === 1 ? "" : "s"}`).join(", ");
  return (
    `clientdb: ${list} ${untracked.length === 1 && untracked[0]!.rows === 1 ? "is" : "are"} not tracked (written outside clientdb, e.g. by a seed script), so clients never receive them. ` +
    `Run engine.migrate() (or engine.reconcile()) to sync them, and capture future writes with the triggers from \`npx clientdb-prisma triggers\`.`
  );
}

/** Body of `POST …/pull`. `transactions` lets a client push and pull in one round trip. */
export interface PullRequestBody {
  readonly protocol: number;
  readonly clientId: string;
  readonly since: string;
  /** The client's load mode (default `"schema"`). */
  readonly load?: LoadMode;
  readonly knownGroups?: readonly string[];
  readonly clientIds?: readonly string[];
  readonly pending?: readonly string[];
  readonly transactions?: readonly WireTransaction[];
  readonly interest?: Interest;
}

/** Body of `POST …/partial`: the load keys a client read in one tick. */
export interface PartialRequestBody {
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

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });

function ndjson(iterator: AsyncIterator<unknown>): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { value, done } = await iterator.next();
        if (done) controller.close();
        else controller.enqueue(encoder.encode(`${JSON.stringify(value)}\n`));
      } catch (error) {
        controller.error(error);
      }
    },
    async cancel() {
      await iterator.return?.();
    },
  });
  return new Response(stream, { headers: { "content-type": "application/x-ndjson", "cache-control": "no-store" } });
}

/**
 * Fetch-standard (`Request` → `Response`) sync endpoints, usable from any runtime that speaks the Fetch
 * API (Next.js route handlers, Node, Bun, Deno with a Postgres driver). Routes by the last path segment:
 * - `GET  …/bootstrap`: NDJSON bootstrap (`?load=lazy`: only `meta` and `end`; `?load=all`: every model).
 * - `POST …/pull`: NDJSON catch-up from `since` (optionally pushing `transactions` first).
 * - `POST …/push`: apply transactions (idempotent), JSON results.
 * - `GET  …/partial?model=&field=&key=`: JSON `{ actions, covered }` for a lazy load (`field` one of the model's load keys).
 * - `POST …/partial` with `{ loads: [{ model, field, key }] }`: the same for many loads at once.
 * - `POST …/query` with `{ model, where, orderBy, limit, after }`: one page of a server query, JSON
 *   `{ actions, covered, ids, cursor }`; 403/400 `{ t: "error", code, message }` outside the model's `query` rules.
 * - `POST …/force-sync` with `{ model, ids }`: repairs those rows (see `SyncEngine.forceSync`), JSON
 *   `{ actions, covered, repaired, missing }`.
 *
 * A session that may not do what a request asks (`SyncSession.load`, `SyncSession.forceSync`) is answered 403
 * `{ t: "error", code: "NotAllowed", permission, message }`.
 * - `GET  …/token` (with `tokens`): a short-lived sync token carrying the signed-in session.
 */
export function createFetchHandler(engine: SyncEngine, options: FetchHandlerOptions): (request: Request) => Promise<Response> {
  if (options.tokens) assertSecret(options.tokens.secret, "createFetchHandler({ tokens })");
  const inline = options.inlineSequencing !== false;
  const anonymous = options.anonymous === true;
  const mismatch = isProduction() ? null : anonymousMismatch(engine.plan.usesPublic, anonymous);
  if (mismatch) console.warn(mismatch);
  const readOnly = options.readOnly === true;
  const resolve = async (request: Request, route: string): Promise<Session | null> => {
    // A token is never traded for a new one: `/token` always asks `session()`.
    const token = options.tokens && route !== "token" ? requestToken(request) : null;
    if (token && options.tokens) {
      const verified = await verifySyncToken(token, options.tokens.secret);
      if (verified && (verified.session.viewer !== null || anonymous)) return readOnly ? { ...verified.session, readOnly } : verified.session;
    }
    return resolveSession(options.session ? await options.session(request) : null, { anonymous, readOnly });
  };
  const bodyLimit = options.bodyLimit ?? DEFAULT_BODY_LIMIT;
  if (options.cors?.origin === "*" && options.cors.credentials) throw new Error('clientdb: cors.credentials needs explicit origins, not origin: "*"');
  let untrackedCheck: Promise<void> | null = (options.warnUntracked ?? !isProduction()) ? null : Promise.resolve();

  const handle = async (request: Request): Promise<Response> => {
    untrackedCheck ??= Promise.all([engine.untracked(), engine.uncaptured()]).then(
      ([untracked, uncaptured]) => {
        const warning = untrackedWarning(untracked);
        if (warning) console.warn(warning);
        if (uncaptured.length) {
          console.warn(
            `clientdb: writes to ${uncaptured.join(", ")} made outside clientdb (Prisma Client, SQL) won't reach clients: their tables have no clientdb capture triggers. ` +
              `Save the output of \`npx clientdb-prisma triggers\` as a migration, or call engine.changed() after such writes.`,
          );
        }
      },
      () => {},
    );
    await untrackedCheck;
    const problem = await engine.servingProblem();
    if (problem) return json({ t: "error", code: "NotMigrated", message: problem }, 503);
    const url = new URL(request.url);
    const route = url.pathname.split("/").filter(Boolean).pop() ?? "";
    const session = await resolve(request, route);
    if (!session) return json({ t: "error", code: "Unauthorized", message: "no signed-in session" }, 401);
    if (route === "token" && request.method === "GET" && options.tokens) return json(await mintSyncToken(session, options.tokens));
    if (route === "bootstrap" && request.method === "GET") {
      const models = url.searchParams.get("models");
      const load = loadParameter(url.searchParams.get("load"));
      if (!load) return json({ t: "error", code: "Validation", message: 'load must be "lazy", "schema" or "all"' }, 400);
      assertLoadAllowed(session, load);
      const bootstrap = engine.bootstrap(session, {
        models: models ? models.split(",") : undefined,
        load,
        sequenceInline: inline,
      });
      return ndjson(bootstrap[Symbol.asyncIterator]());
    }
    if (route === "pull" && request.method === "POST") {
      const body = (await readJson(request, bodyLimit)) as PullRequestBody;
      if (!body?.clientId || body.since === undefined) return json({ error: "clientId and since are required" }, 400);
      if (body.protocol !== PROTOCOL_VERSION) return json({ t: "error", code: "ProtocolMismatch", message: `server speaks protocol ${PROTOCOL_VERSION}` }, 409);
      const load = loadParameter(body.load ?? null);
      if (!load) return json({ t: "error", code: "Validation", message: 'load must be "lazy", "schema" or "all"' }, 400);
      assertLoadAllowed(session, load);
      if (body.interest !== undefined) {
        try {
          new InterestMatcher(engine.schema, body.interest);
        } catch (error) {
          if (error instanceof InterestError) return json({ t: "error", code: "Validation", message: error.message }, 400);
          throw error;
        }
      }
      return ndjson(
        engine
          .pull({
            session,
            load,
            clientId: body.clientId,
            since: String(body.since),
            knownGroups: body.knownGroups ?? [],
            clientIds: body.clientIds,
            pending: body.pending,
            transactions: body.transactions,
            interest: body.interest,
            sequenceInline: inline,
          })
          [Symbol.asyncIterator](),
      );
    }
    if (route === "push" && request.method === "POST") {
      const body = (await readJson(request, bodyLimit)) as PushRequestBody;
      if (!body?.clientId || !Array.isArray(body.transactions)) return json({ error: "clientId and transactions are required" }, 400);
      const results = await engine.push({ session, clientId: body.clientId, transactions: body.transactions, sequenceInline: inline });
      return json({ results });
    }
    if (route === "partial" && request.method === "GET") {
      const field = url.searchParams.get("field") || null;
      const load = { model: url.searchParams.get("model") ?? "", field, key: field === null ? null : url.searchParams.get("key") };
      return json(await engine.partialMany(session, [load], { sequenceInline: inline }));
    }
    if (route === "partial" && request.method === "POST") {
      const body = (await readJson(request, bodyLimit)) as PartialRequestBody;
      if (!Array.isArray(body?.loads) || body.loads.length > 1000) return json({ error: "loads (at most 1000) are required" }, 400);
      const loads = body.loads.map((load) => ({ model: String(load.model), field: load.field ?? null, key: load.field == null ? null : load.key }));
      return json(await engine.partialMany(session, loads, { sequenceInline: inline }));
    }
    if (route === "query" && request.method === "POST") {
      const body = (await readJson(request, bodyLimit)) as QueryRequest;
      return json(await engine.query(session, body, { sequenceInline: inline }));
    }
    if (route === "force-sync" && request.method === "POST") {
      const body = (await readJson(request, bodyLimit)) as ForceSyncRequest;
      return json(await engine.forceSync(session, body, { sequenceInline: inline }));
    }
    return json({ error: "not found" }, 404);
  };

  return async (request) => {
    const cors = corsHeaders(options.cors, request);
    if (request.method === "OPTIONS") {
      const preflight: Record<string, string> = cors["access-control-allow-origin"]
        ? {
            "access-control-allow-methods": "GET, POST",
            "access-control-allow-headers": request.headers.get("access-control-request-headers") ?? "authorization, content-type",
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
        console.error("clientdb: request failed on a transient database error", error.cause);
        response = json({ t: "error", code: "Unavailable", message: error.message }, 503);
      } else {
        console.error("clientdb: request failed", error);
        // Database errors name tables and constraints; outside development, clients only learn that it failed.
        response = json({ error: isProduction() ? "internal error" : (error as Error).message }, 500);
      }
    }
    for (const [name, value] of Object.entries(cors)) response.headers.set(name, value);
    return response;
  };
}
