import { PROTOCOL_VERSION, type WireTransaction } from "@clientdb/core";
import { authContext, mintSyncToken, requestToken, verifyJwtToken, type AuthContext, type SyncTokenOptions, type ViewerFn } from "./auth";
import type { SyncEngine } from "./engine";

export interface FetchHandlerOptions {
  /**
   * Who is making the request: the id of a row of the viewer model, or null when nobody is signed in.
   * Read it from your auth library's session (cookie) or a verified token, never from the request body.
   * Return `{ viewer, tenant }` to pick a tenant of engine-owned tables.
   */
  readonly viewer: ViewerFn<Request>;
  /** Serve requests whose viewer is null as anonymous, read-only sessions that see only `public` rows (default: 401). */
  readonly anonymous?: boolean;
  /**
   * Short-lived sync tokens: adds `GET …/token`, which answers the signed-in viewer's token, and accepts
   * those tokens as `Authorization: Bearer …`. Needed when realtime runs on another host.
   */
  readonly tokens?: SyncTokenOptions;
  /**
   * Sequence inline (after pushes, before pulls) so no long-running process is needed. Defaults to true;
   * set false when a background sequencer (`engine.start()`) runs elsewhere.
   */
  readonly inlineSequencing?: boolean;
  /**
   * On the first request, warn (`console.warn`) about rows written outside clientdb that clients never
   * receive (`engine.untracked()`) and synced tables without capture triggers (`engine.uncaptured()`).
   * Default: on unless `NODE_ENV` is `production`.
   */
  readonly warnUntracked?: boolean;
}

const isProduction = () => (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env?.NODE_ENV === "production";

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
  readonly since: string | number;
  readonly knownGroups?: readonly string[];
  readonly clientIds?: readonly string[];
  readonly pending?: readonly string[];
  readonly transactions?: readonly WireTransaction[];
}

/** Body of `POST …/partial`: the coverages a client read in one tick. */
export interface PartialRequestBody {
  readonly loads: readonly { readonly model: string; readonly field: string | null; readonly key: string | null }[];
}

export interface PushRequestBody {
  readonly clientId: string;
  readonly transactions: readonly WireTransaction[];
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
 * - `GET  …/bootstrap`: NDJSON full bootstrap.
 * - `POST …/pull`: NDJSON catch-up from `since` (optionally pushing `transactions` first).
 * - `POST …/push`: apply transactions (idempotent), JSON results.
 * - `GET  …/partial?model=&field=&key=`: JSON upsert actions for a partial model.
 * - `POST …/partial` with `{ loads: [{ model, field, key }] }`: the same for many coverages at once.
 * - `GET  …/token` (with `tokens`): a short-lived sync token for the signed-in viewer.
 */
export function createFetchHandler(engine: SyncEngine, options: FetchHandlerOptions): (request: Request) => Promise<Response> {
  const inline = options.inlineSequencing !== false;
  const anonymous = options.anonymous === true;
  const resolveViewer = async (request: Request, route: string): Promise<AuthContext | null> => {
    const token = options.tokens && route !== "token" ? requestToken(request) : null;
    if (token && options.tokens) {
      const claims = await verifyJwtToken(token, { secret: options.tokens.secret });
      if (claims) return authContext({ viewer: typeof claims.sub === "string" ? claims.sub : null, tenant: typeof claims.tid === "string" ? claims.tid : null }, anonymous);
    }
    return authContext(await options.viewer(request), anonymous);
  };
  let untrackedCheck: Promise<void> | null = (options.warnUntracked ?? !isProduction()) ? null : Promise.resolve();
  return async (request) => {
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
    const ctx = await resolveViewer(request, route);
    if (!ctx) return json({ t: "error", code: "Unauthorized", message: "no signed-in viewer" }, 401);
    try {
      if (route === "token" && request.method === "GET" && options.tokens) return json(await mintSyncToken(ctx, options.tokens));
      if (route === "bootstrap" && request.method === "GET") {
        const models = url.searchParams.get("models");
        return ndjson(engine.bootstrap(ctx.tenantId, ctx.viewerId, undefined, models ? models.split(",") : undefined)[Symbol.asyncIterator]());
      }
      if (route === "pull" && request.method === "POST") {
        const body = (await request.json()) as PullRequestBody;
        if (!body?.clientId || body.since === undefined) return json({ error: "clientId and since are required" }, 400);
        if (body.protocol !== PROTOCOL_VERSION) return json({ t: "error", code: "ProtocolMismatch", message: `server speaks protocol ${PROTOCOL_VERSION}` }, 409);
        return ndjson(
          engine
            .pull({
              tenantId: ctx.tenantId,
              viewerId: ctx.viewerId,
              clientId: body.clientId,
              since: Number(body.since),
              knownGroups: body.knownGroups ?? [],
              clientIds: body.clientIds,
              pending: body.pending,
              transactions: body.transactions,
              sequenceInline: inline,
            })
            [Symbol.asyncIterator](),
        );
      }
      if (route === "push" && request.method === "POST") {
        const body = (await request.json()) as PushRequestBody;
        if (!body?.clientId || !Array.isArray(body.transactions)) return json({ error: "clientId and transactions are required" }, 400);
        const results = await engine.push({ tenantId: ctx.tenantId, viewerId: ctx.viewerId, clientId: body.clientId, transactions: body.transactions, sequenceInline: inline });
        return json({ results });
      }
      if (route === "partial" && request.method === "GET") {
        const field = url.searchParams.get("field");
        const actions = await engine.partial(ctx.tenantId, ctx.viewerId, url.searchParams.get("model") ?? "", field || null, url.searchParams.get("key"));
        return json(actions);
      }
      if (route === "partial" && request.method === "POST") {
        const body = (await request.json()) as PartialRequestBody;
        if (!Array.isArray(body?.loads) || body.loads.length > 1000) return json({ error: "loads (at most 1000) are required" }, 400);
        return json(await engine.partialMany(ctx.tenantId, ctx.viewerId, body.loads.map((load) => ({ model: String(load.model), field: load.field ?? null, key: load.key }))));
      }
      return json({ error: "not found" }, 404);
    } catch (error) {
      return json({ error: (error as Error).message }, 500);
    }
  };
}
