import type { SyncEngine } from "./engine";
import { createFetchHandler, type AuthContext } from "./fetch";

export interface ClientdbHandlerOptions {
  /** Verifies the request (e.g. a session cookie or bearer token) and returns tenant and viewer. */
  readonly auth: (request: Request) => Promise<AuthContext | null> | AuthContext | null;
  /** Sequence inline in the request (default true): no background process needed on serverless hosts. */
  readonly inlineSequencing?: boolean;
  /** Warn in development about rows written outside clientdb (see `FetchHandlerOptions.warnUntracked`). */
  readonly warnUntracked?: boolean;
}

/**
 * Next.js App Router plug-in. In `app/api/sync/[...path]/route.ts`:
 *
 * ```ts
 * export const { GET, POST } = clientdbHandler(engine, { auth });
 * ```
 *
 * No route segment config: route handlers default to the Node.js runtime and reading the request makes
 * them dynamic. (`runtime`/`dynamic` exports are build errors under Next 16 `cacheComponents`.)
 *
 * Serves `…/bootstrap`, `…/pull`, `…/push` and `…/partial`. Pair it with `createSyncClient({ realtime: false })`.
 */
export function clientdbHandler(engine: SyncEngine, options: ClientdbHandlerOptions) {
  const handler = createFetchHandler(engine, { authenticate: options.auth, inlineSequencing: options.inlineSequencing, warnUntracked: options.warnUntracked });
  const route = (request: Request, _context?: unknown) => handler(request);
  return { GET: route, POST: route };
}
