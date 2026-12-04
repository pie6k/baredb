import type { SqlExecutor, TransactionRunner } from "@clientdb/server";

/**
 * What `prismaTransaction` needs of a Prisma client (5, 6 or 7): interactive transactions, whose transaction client is
 * `T`. Prisma declares `$transaction` with overloads; `T` is inferred from the one that takes a function.
 */
export interface PrismaTransactionCapable<T> {
  $transaction<R>(work: (transaction: T) => Promise<R>, options?: { maxWait?: number; timeout?: number; isolationLevel?: any }): Promise<R>;
}

export interface PrismaTransactionOptions {
  /** How long the transaction may run, in ms, `beforeCommit` included (Prisma's default: 5,000). */
  readonly timeoutMs?: number;
  /** How long to wait for a connection from Prisma's pool, in ms (Prisma's default: 2,000). */
  readonly maxWaitMs?: number;
  readonly isolationLevel?: "ReadCommitted" | "RepeatableRead" | "Serializable";
}

interface RawQueries {
  $queryRawUnsafe(query: string, ...values: unknown[]): Promise<unknown>;
}

/**
 * Writes clients' changes in a Prisma interactive transaction (`createEngine({ transaction: prismaTransaction(prisma) })`),
 * so `beforeCommit` can write with Prisma in the same commit: `$.transaction` is Prisma's transaction client. The engine
 * runs its own statements through `$queryRawUnsafe` on that client.
 */
export function prismaTransaction<T>(prisma: PrismaTransactionCapable<T>, options: PrismaTransactionOptions = {}): NoInfer<TransactionRunner<T>> {
  const settings = {
    ...(options.timeoutMs !== undefined ? { timeout: options.timeoutMs } : {}),
    ...(options.maxWaitMs !== undefined ? { maxWait: options.maxWaitMs } : {}),
    ...(options.isolationLevel !== undefined ? { isolationLevel: options.isolationLevel } : {}),
  };
  return async (work) => {
    try {
      return await prisma.$transaction(async (transaction) => work(prismaExecutor(transaction as unknown as RawQueries), transaction), settings);
    } catch (error) {
      throw databaseError(error);
    }
  };
}

/** Runs the engine's statements on a Prisma client, answering as `pg` does: `int8` as text, rows and their count. */
function prismaExecutor(client: RawQueries): SqlExecutor {
  return {
    async query(text, params = []) {
      try {
        const rows = (await client.$queryRawUnsafe(text, ...params)) as Record<string, unknown>[];
        for (const row of rows) for (const [key, value] of Object.entries(row)) if (typeof value === "bigint") row[key] = value.toString();
        return { rows, rowCount: rows.length };
      } catch (error) {
        throw databaseError(error);
      }
    },
  };
}

/** Prisma's error codes for failures the engine handles by SQLSTATE: conflicts it retries, connections it reports as transient. */
const PRISMA_CODES: Readonly<Record<string, string>> = {
  P2034: "40001", // write conflict or deadlock
  P1001: "08001", // can't reach the database
  P1002: "08001", // timed out reaching it
  P1008: "57014", // operation timed out
  P1017: "08006", // the server closed the connection
};

/**
 * The error with the database's SQLSTATE in `code` (and its message), as `pg` reports it: Prisma 5 and 6 put it in
 * `meta.code`, Prisma 7's driver adapters in `meta.driverAdapterError.cause.originalCode`. The original is the cause.
 */
function databaseError(error: unknown): unknown {
  if (!error || typeof error !== "object") return error;
  const prismaError = error as {
    code?: unknown;
    message?: string;
    meta?: { code?: unknown; message?: unknown; driverAdapterError?: { cause?: { originalCode?: unknown; originalMessage?: unknown; constraint?: { index?: unknown } } } };
  };
  if (typeof prismaError.code === "string" && /^[0-9A-Z]{5}$/.test(prismaError.code) && !prismaError.code.startsWith("P")) return error;
  const cause = prismaError.meta?.driverAdapterError?.cause;
  const sqlState = [cause?.originalCode, prismaError.meta?.code].find((code): code is string => typeof code === "string" && /^[0-9A-Z]{5}$/.test(code));
  const code = sqlState ?? (typeof prismaError.code === "string" ? PRISMA_CODES[prismaError.code] : undefined);
  if (!code) return error;
  const message = [cause?.originalMessage, prismaError.meta?.message].find((text): text is string => typeof text === "string") ?? prismaError.message ?? String(error);
  // The unique index a duplicate hit, as pg reports it in `constraint`: Prisma 7's adapters name it, Prisma 5 and 6
  // only quote it in Postgres's message ("… violates unique constraint "Tag_teamId_nameKey_key"").
  const constraint = typeof cause?.constraint?.index === "string" ? cause.constraint.index : /unique constraint "((?:[^"]|"")+)"/.exec(message)?.[1]?.replaceAll('""', '"');
  // Prisma 5 and 6 pass only Postgres's detail ("Key (a, b)=(…) already exists."), which names the key's columns.
  const detail = [prismaError.meta?.message, cause?.originalMessage].find((text): text is string => typeof text === "string" && text.startsWith("Key ("));
  return Object.assign(new Error(message, { cause: error }), { code, ...(constraint ? { constraint } : {}), ...(detail ? { detail } : {}) });
}
