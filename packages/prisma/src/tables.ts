import type { Queryable } from "@clientdb/server";

/** Minimal surface of a Prisma Client or interactive-transaction client. */
export interface PrismaRawClient {
  $queryRawUnsafe<T = unknown>(query: string, ...values: unknown[]): Promise<T>;
}

/**
 * Runs engine SQL on a Prisma (transaction) client, e.g. `engine.track(prismaExecutor(tx), changes)` inside
 * `prisma.$transaction(async (tx) => …)`, so the sync log commits atomically with the app's writes.
 */
export function prismaExecutor(client: PrismaRawClient): Queryable {
  return {
    async query(sql, params = []) {
      const rows = await client.$queryRawUnsafe<Record<string, unknown>[]>(sql, ...params);
      return { rows, rowCount: rows.length };
    },
  };
}
