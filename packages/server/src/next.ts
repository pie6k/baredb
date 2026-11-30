import type { SyncEngine } from "./engine";
import { createFetchHandler, type AuthContext } from "./fetch";

export interface ClientdbHandlerOptions {
  /** Verifies the request (e.g. a session cookie or bearer token) and returns tenant and viewer. */
  readonly auth: (request: Request) => Promise<AuthContext | null> | AuthContext | null;
  /** Sequence inline in the request (default true): no background process needed on serverless hosts. */
  readonly inlineSequencing?: boolean;
}

/**
 * Next.js App Router plug-in. In `app/api/sync/[...path]/route.ts`:
 *
 * ```ts
 * export const runtime = "nodejs"; // Postgres needs TCP
 * export const { GET, POST } = clientdbHandler(engine, { auth });
 * ```
 *
 * Serves `…/bootstrap`, `…/pull`, `…/push` and `…/partial`. Pair it with `createSyncClient({ realtime: false })`.
 */
export function clientdbHandler(engine: SyncEngine, options: ClientdbHandlerOptions) {
  const handler = createFetchHandler(engine, { authenticate: options.auth, inlineSequencing: options.inlineSequencing });
  const route = (request: Request, _context?: unknown) => handler(request);
  return { GET: route, POST: route };
}
