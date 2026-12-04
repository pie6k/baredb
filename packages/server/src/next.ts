import type { AnySchema } from "@clientdb/schema";
import type { SyncEngine } from "./engine";
import { createFetchHandler, type FetchHandlerOptions } from "./fetch";

export type ClientdbHandlerOptions<S extends AnySchema = AnySchema> = FetchHandlerOptions<S>;

/**
 * Next.js App Router plug-in. In `app/api/sync/[...path]/route.ts`:
 *
 * ```ts
 * export const { GET, POST } = clientdbHandler(engine, {
 *   session: async () => {
 *     const signedIn = await auth();
 *     return signedIn ? { viewer: signedIn.user.id } : null;
 *   },
 * });
 * ```
 *
 * No route segment config: route handlers default to the Node.js runtime and reading the request makes
 * them dynamic. (`runtime`/`dynamic` exports are build errors under Next 16 `cacheComponents`.)
 *
 * Serves `…/bootstrap`, `…/pull`, `…/push`, `…/partial`, `…/query`, `…/force-sync` (and `…/token` with `tokens`). Pair it with
 * `createDatabaseClient({ schema })`, whose default url is `/api/sync`.
 */
export function clientdbHandler<S extends AnySchema>(engine: SyncEngine<S>, options: ClientdbHandlerOptions<NoInfer<S>>) {
  const handler = createFetchHandler(engine, options);
  const route = (request: Request, _context?: unknown) => handler(request);
  return { GET: route, POST: route };
}
