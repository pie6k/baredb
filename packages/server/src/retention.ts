import type { SyncEngine } from "./engine";

/** How long something is kept: days (`"30d"`) or hours (`"12h"`). */
export type RetentionPeriod = `${number}d` | `${number}h`;

export interface RetentionOptions {
  /**
   * Sync-log entries older than this are deleted (at least `"1h"`; default: kept forever). A client last synced
   * before the oldest kept entry loads afresh, keeping its unsent changes.
   */
  readonly log?: RetentionPeriod;
  /**
   * The ids of applied client transactions, which drop resent ones, are deleted after this (at least `log`;
   * default: the longer of `log` and `"90d"`, or kept forever without `log`). A transaction resent after its id
   * is gone, that the server may have applied, is refused as `Stale` instead of applied again.
   */
  readonly transactions?: RetentionPeriod;
  /** Rows archived longer than this are deleted, and the deletes sync (default: kept forever). */
  readonly archived?: RetentionPeriod;
}

/** What `engine.prune()` deleted. */
export interface PruneResult {
  readonly logEntries: number;
  /** Ids of applied client transactions, kept to drop resent ones. */
  readonly transactions: number;
  /** Rows archived longer than `retention.archived`, per model. */
  readonly archived: Readonly<Record<string, number>>;
  /** Archived rows that stay because a relation with `onDelete: "restrict"` still points at them, per model. */
  readonly archivedKept: Readonly<Record<string, number>>;
}

/** Retention periods in milliseconds; null keeps forever. */
export interface Retention {
  readonly log: number | null;
  readonly transactions: number | null;
  readonly archived: number | null;
}

const HOUR = 3_600_000;
const DEFAULT_TRANSACTIONS = 90 * 24 * HOUR;
const BATCH = 5_000;

function periodMs(option: string, period: unknown): number {
  const match = typeof period === "string" ? /^(\d+(?:\.\d+)?)(d|h)$/.exec(period) : null;
  if (!match) throw new Error(`createEngine: retention.${option} takes a period such as "30d" or "12h" (got ${JSON.stringify(period)})`);
  const ms = Number(match[1]) * (match[2] === "d" ? 24 : 1) * HOUR;
  if (ms <= 0) throw new Error(`createEngine: retention.${option} must be longer than zero`);
  return ms;
}

export function parseRetention(options: RetentionOptions | undefined): Retention {
  const log = options?.log === undefined ? null : periodMs("log", options.log);
  if (log !== null && log < HOUR) throw new Error(`createEngine: retention.log must be at least "1h", so processes following the log never miss entries`);
  const transactions = options?.transactions === undefined ? (log === null ? null : Math.max(log, DEFAULT_TRANSACTIONS)) : periodMs("transactions", options.transactions);
  if (transactions !== null && log !== null && transactions < log) throw new Error(`createEngine: retention.transactions must be at least retention.log`);
  return { log, transactions, archived: options?.archived === undefined ? null : periodMs("archived", options.archived) };
}

/**
 * Deletes sync-log entries older than `ageMs`, from the oldest on: the log stays a contiguous range, so the oldest
 * kept entry tells which positions clients can resume from (`resumeProblem`). The newest entry always stays, and so
 * do entries this process hasn't published to its connections yet (`publishedThrough`), and the entry before the
 * oldest one kept: a client positioned there resumes, once its nonce matched.
 */
export async function pruneLog(engine: SyncEngine, ageMs: number, publishedThrough: number | null): Promise<number> {
  const keepFrom = await logKeepFrom(engine, ageMs, publishedThrough);
  let deleted = 0;
  for (;;) {
    const result = await engine.pool.query(`DELETE FROM clientdb_log WHERE sync_id IN (SELECT sync_id FROM clientdb_log WHERE sync_id < $1 ORDER BY sync_id LIMIT $2)`, [keepFrom, BATCH]);
    deleted += result.rowCount ?? 0;
    if ((result.rowCount ?? 0) < BATCH) return deleted;
  }
}

async function logKeepFrom(engine: SyncEngine, ageMs: number, publishedThrough: number | null): Promise<number> {
  // No head row: the engine's tables exist (an app's migration created them) but clientdb never sequenced anything.
  const head = Number((await engine.pool.query(`SELECT head FROM clientdb_head WHERE id = 1`)).rows[0]?.head ?? 0);
  const newer = await engine.pool.query(`SELECT sync_id FROM clientdb_log WHERE created_at >= now() - make_interval(secs => $1) ORDER BY sync_id LIMIT 1`, [ageMs / 1000]);
  const keepFrom = Math.min(newer.rows[0] ? Number(newer.rows[0].sync_id) : head, head);
  return (publishedThrough === null ? keepFrom : Math.min(keepFrom, publishedThrough + 1)) - 1;
}

/** What `engine.prune()` would delete now, counted without deleting anything. Archived rows a restricting relation keeps count as deleted. */
export async function prunable(engine: SyncEngine, retention: Retention): Promise<PruneResult> {
  const count = async (sql: string, params: unknown[]) => Number((await engine.pool.query(sql, params)).rows[0].count);
  const archived: Record<string, number> = {};
  if (retention.archived !== null) {
    const before = Date.now() - retention.archived;
    for (const meta of Object.values(engine.schema.meta)) {
      if (!meta.archivable || meta.serverOnly) continue;
      let after: { tenantId: string; id: string } | null = null;
      for (;;) {
        const rows = await engine.withTenant("*", (client) => engine.tables.archivedBefore(client, meta.name, before, after, BATCH), "BEGIN READ ONLY");
        if (rows.length === 0) break;
        archived[meta.name] = (archived[meta.name] ?? 0) + rows.length;
        after = rows[rows.length - 1]!;
      }
    }
  }
  return {
    logEntries: retention.log === null ? 0 : await count(`SELECT count(*) FROM clientdb_log WHERE sync_id < $1`, [await logKeepFrom(engine, retention.log, null)]),
    transactions: retention.transactions === null ? 0 : await count(`SELECT count(*) FROM clientdb_transactions WHERE created_at < now() - make_interval(secs => $1)`, [retention.transactions / 1000]),
    archived,
    archivedKept: {},
  };
}

/**
 * Deletes the ids of client transactions applied more than `ageMs` ago. With each batch, the dedupe horizon moves past
 * the highest head a deleted id was applied at (the current head for ids recorded without one): a resend whose base
 * is below it may have been applied (`Stale`).
 */
export async function pruneTransactions(engine: SyncEngine, ageMs: number): Promise<number> {
  let deleted = 0;
  for (;;) {
    const result = await engine.pool.query(
      `WITH pruned AS (
         DELETE FROM clientdb_transactions WHERE ctid IN (SELECT ctid FROM clientdb_transactions WHERE created_at < now() - make_interval(secs => $1) LIMIT $2) RETURNING head
       ), horizon AS (
         UPDATE clientdb_head SET transactions_horizon = GREATEST(transactions_horizon, (SELECT max(COALESCE(pruned.head, clientdb_head.head)) + 1 FROM pruned)) WHERE id = 1 AND EXISTS (SELECT 1 FROM pruned)
       )
       SELECT count(*)::int AS deleted FROM pruned`,
      [ageMs / 1000, BATCH],
    );
    const batch = result.rows[0].deleted as number;
    deleted += batch;
    if (batch < BATCH) return deleted;
  }
}

/**
 * Deletes rows of archivable models archived more than `ageMs` ago, as system writes: rows that reference them with `onDelete: "cascade"` go with them
 * and clients receive the deletes. A row a restricting relation still points at stays (`kept`).
 */
export async function purgeArchived(engine: SyncEngine, ageMs: number): Promise<{ archived: Record<string, number>; archivedKept: Record<string, number> }> {
  const archived: Record<string, number> = {};
  const archivedKept: Record<string, number> = {};
  const before = Date.now() - ageMs;
  for (const meta of Object.values(engine.schema.meta)) {
    if (!meta.archivable || meta.serverOnly) continue;
    let after: { tenantId: string; id: string } | null = null;
    for (;;) {
      const rows = await engine.withTenant("*", (client) => engine.tables.archivedBefore(client, meta.name, before, after, 500), "BEGIN READ ONLY");
      if (rows.length === 0) break;
      after = rows[rows.length - 1]!;
      const byTenant = new Map<string, string[]>();
      for (const row of rows) byTenant.set(row.tenantId, [...(byTenant.get(row.tenantId) ?? []), row.id]);
      for (const [tenant, ids] of byTenant) {
        if (await deleteRows(engine, tenant, meta.name, ids)) {
          archived[meta.name] = (archived[meta.name] ?? 0) + ids.length;
          continue;
        }
        // One of them is refused (or already went with an archived parent): delete them one by one.
        for (const id of ids) {
          if (await deleteRows(engine, tenant, meta.name, [id])) archived[meta.name] = (archived[meta.name] ?? 0) + 1;
          else if (await engine.withTenant(tenant, (client) => engine.tables.get(client, tenant, meta.name, id, null), "BEGIN READ ONLY")) archivedKept[meta.name] = (archivedKept[meta.name] ?? 0) + 1;
        }
      }
    }
  }
  return { archived, archivedKept };
}

async function deleteRows(engine: SyncEngine, tenant: string, model: string, ids: readonly string[]): Promise<boolean> {
  try {
    await engine.systemWrite(ids.map((id) => ({ type: "delete", model, id })), { tenant });
    return true;
  } catch {
    return false;
  }
}
