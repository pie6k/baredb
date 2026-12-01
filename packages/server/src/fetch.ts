import { PROTOCOL_VERSION, type WireTx } from "@clientdb/core";
import type { SyncEngine } from "./engine";

export interface AuthContext {
  readonly tenantId: string;
  /** Member id; `null` for anonymous (public, read-only) sessions. */
  readonly viewerId: string | null;
}

export interface FetchHandlerOptions {
  /** Verifies the request (cookie, `Authorization` header, `token` query parameter…). Return null to refuse. */
  readonly authenticate: (request: Request) => Promise<AuthContext | null> | AuthContext | null;
  /**
   * Sequence inline (after pushes, before pulls) so no long-running process is needed. Defaults to true;
   * set false when a background sequencer (`engine.start()`) runs elsewhere.
   */
  readonly inlineSequencing?: boolean;
  /**
   * On the first request, warn (`console.warn`) about rows written outside clientdb that clients never
   * receive (see `engine.untracked()`). Default: on unless `NODE_ENV` is `production`.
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
    `Run engine.migrate() to adopt them, and pass app writes to engine.track() in the same transaction.`
  );
}

/** Body of `POST …/pull`. `txs` lets a client push and pull in one round trip. */
export interface PullRequestBody {
  readonly protocol: number;
  readonly clientId: string;
  readonly since: string | number;
  readonly knownGroups?: readonly string[];
  readonly clientIds?: readonly string[];
  readonly pending?: readonly string[];
  readonly txs?: readonly WireTx[];
}

export interface PushRequestBody {
  readonly clientId: string;
  readonly txs: readonly WireTx[];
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
 * - `POST …/pull`: NDJSON catch-up from `since` (optionally pushing `txs` first).
 * - `POST …/push`: apply transactions (idempotent), JSON results.
 * - `GET  …/partial?model=&field=&key=`: JSON upsert actions for a partial model.
 */
export function createFetchHandler(engine: SyncEngine, options: FetchHandlerOptions): (request: Request) => Promise<Response> {
  const inline = options.inlineSequencing !== false;
  let untrackedCheck: Promise<void> | null = (options.warnUntracked ?? !isProduction()) ? null : Promise.resolve();
  return async (request) => {
    untrackedCheck ??= engine.untracked().then(
      (untracked) => {
        const warning = untrackedWarning(untracked);
        if (warning) console.warn(warning);
      },
      () => {},
    );
    await untrackedCheck;
    const url = new URL(request.url);
    const route = url.pathname.split("/").filter(Boolean).pop() ?? "";
    const ctx = await options.authenticate(request);
    if (!ctx) return json({ error: "unauthorized" }, 401);
    try {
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
              txs: body.txs,
              sequenceInline: inline,
            })
            [Symbol.asyncIterator](),
        );
      }
      if (route === "push" && request.method === "POST") {
        const body = (await request.json()) as PushRequestBody;
        if (!body?.clientId || !Array.isArray(body.txs)) return json({ error: "clientId and txs are required" }, 400);
        const results = await engine.push({ tenantId: ctx.tenantId, viewerId: ctx.viewerId, clientId: body.clientId, txs: body.txs, sequenceInline: inline });
        return json({ results });
      }
      if (route === "partial" && request.method === "GET") {
        const field = url.searchParams.get("field");
        const actions = await engine.partial(ctx.tenantId, ctx.viewerId, url.searchParams.get("model") ?? "", field || null, url.searchParams.get("key"));
        return json(actions);
      }
      return json({ error: "not found" }, 404);
    } catch (error) {
      return json({ error: (error as Error).message }, 500);
    }
  };
}
