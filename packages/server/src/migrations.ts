import { diffSnapshots, hashString, schemaSnapshot, stableStringify, type SchemaChange, type SchemaSnapshot } from "@clientdb/schema";
import { randomBytes } from "node:crypto";
import type { PoolClient } from "pg";
import type { SyncEngine } from "./engine";
import { setupProblems, setupStatements, triggerTables } from "./pg/setup";
import type { Queryable } from "./pg/tables";
import { prunable, type PruneResult } from "./retention";

export interface MigrationContext {
  /** The migration's own transaction. */
  readonly client: PoolClient;
  readonly engine: SyncEngine;
}

export interface Migration {
  readonly version: number;
  readonly name?: string;
  /** DDL / data SQL, run in one transaction with the version record. */
  readonly sql?: string | readonly string[];
  readonly run?: (context: MigrationContext) => Promise<void>;
}

export function migration(version: number, definition: Omit<Migration, "version">): Migration {
  return { version, ...definition };
}

export interface MigrateResult {
  readonly applied: number[];
  /** Whether the access plan the database serves changed (clients revalidate under the new one). */
  readonly planChanged: boolean;
}

/** What `migrate()` would do now (`clientdb migrate --dry-run`), read without writing anything. */
export interface MigrationPlan {
  /** Whether setup has never run on this database. */
  readonly firstRun: boolean;
  /** Migrations not applied yet. */
  readonly pending: readonly { readonly version: number; readonly name: string | null }[];
  /** Models and fields added, removed or changed since the last run. */
  readonly changes: readonly SchemaChange[];
  /** Why `migrate()` would refuse to run, or null. */
  readonly refusal: string | null;
  /** The tables whose capture triggers setup would install or replace. */
  readonly setup: readonly string[];
  /** Whether the access plan the database serves would change. */
  readonly planChanged: boolean;
  /** What `engine.prune()` would delete. */
  readonly prune: PruneResult | null;
}

interface StoredPlan {
  readonly hash: string;
  readonly version: string;
  readonly snapshot: SchemaSnapshot | null;
}

/** The plan and schema the last setup recorded; null when it never ran. */
async function storedPlan(q: Queryable): Promise<StoredPlan | null> {
  const exists = await q.query(`SELECT to_regclass('clientdb.plan') AS t`);
  if (!exists.rows[0].t) return null;
  return ((await q.query(`SELECT hash, version, snapshot FROM clientdb.plan WHERE id = 1`)).rows[0] as StoredPlan | undefined) ?? null;
}

const describeChanges = (changes: readonly SchemaChange[]) => changes.map((change) => `${change.kind} ${change.model}${"field" in change ? `.${change.field}` : ""}`).join(", ");

/** Identifies the schema and access plan an engine serves: processes serving another refuse (`Unavailable`). */
export function servingVersion(engine: SyncEngine): string {
  return hashString(stableStringify({ plan: engine.plan.hash, schema: schemaSnapshot(engine.schema) }));
}

/** With engine-owned tables a schema change needs a migration; external tables (e.g. Prisma's) belong to the app. */
function refusal(engine: SyncEngine, stored: StoredPlan | null, migrated: boolean): string | null {
  if (engine.tables.kind === "external" || migrated || !stored?.snapshot) return null;
  const changes = diffSnapshots(stored.snapshot, schemaSnapshot(engine.schema));
  return changes.length ? `Schema changed without a migration: ${describeChanges(changes)}` : null;
}

/**
 * Brings the database to this engine: schema `clientdb`, the model tables (engine-owned), the capture triggers, and
 * the access plan served. A plan other than the stored one appends a `plan` action, after which clients revalidate
 * under the new plan and processes still serving the old one refuse. Returns the statements it ran (or, with
 * `printSql`, would run, without running anything).
 */
export async function setupDatabase(engine: SyncEngine, options: { printSql?: boolean; migrated?: boolean } = {}): Promise<{ statements: string[]; planChanged: boolean }> {
  const input = engine.setupInput();
  if (options.printSql) {
    const existing = await engine.pool.query(`SELECT to_regclass('clientdb.version') AS t`).catch(() => ({ rows: [{ t: null }] }));
    return { statements: await setupStatements(input, existing.rows[0].t ? engine.pool : null), planChanged: false };
  }
  const client = await engine.pool.connect();
  try {
    await client.query(`SELECT pg_advisory_lock(hashtext('clientdb_setup'))`);
    for (let attempt = 1; ; attempt++) {
      try {
        return await setupOnce(engine, input, client, options);
      } catch (error) {
        if (!retryableLockError(error) || attempt >= SETUP_ATTEMPTS) throw error;
        await new Promise((resolve) => setTimeout(resolve, Math.min(1000, 50 * 2 ** attempt) * (0.5 + Math.random())));
      }
    }
  } finally {
    await client.query(`SELECT pg_advisory_unlock(hashtext('clientdb_setup'))`).catch(() => {});
    client.release();
  }
}

const SETUP_ATTEMPTS = 8;
const SETUP_LOCK_TIMEOUT = "3s";

/** Deadlock, serialization failure, or `lock_timeout`: setup lost a race with writers and runs again. */
function retryableLockError(error: unknown): boolean {
  const code = (error as { code?: string } | null)?.code;
  return code === "40P01" || code === "40001" || code === "55P03";
}

async function setupOnce(engine: SyncEngine, input: ReturnType<SyncEngine["setupInput"]>, client: PoolClient, options: { migrated?: boolean }): Promise<{ statements: string[]; planChanged: boolean }> {
  try {
    await client.query("BEGIN");
    // Waiting behind a long transaction on a synced table would hold up every write queued behind this lock.
    await client.query(`SET LOCAL lock_timeout = '${SETUP_LOCK_TIMEOUT}'`);
    await client.query(`SELECT set_config('clientdb.tenant', '*', true)`);
    const statements = await setupStatements(input, client);
    // Writers lock a synced table, then the clientdb tables its trigger writes: setup takes them in the same order.
    // Tables this setup creates have no writers yet.
    const tables = triggerTables(statements);
    const existing = tables.length ? (await client.query(`SELECT name FROM unnest($1::text[]) WITH ORDINALITY AS t(name, n) WHERE to_regclass(name) IS NOT NULL ORDER BY n`, [tables])).rows.map((row) => String(row.name)) : [];
    if (existing.length) await client.query(`LOCK TABLE ${existing.join(", ")} IN ACCESS EXCLUSIVE MODE`);
    for (const statement of statements) await client.query(statement);
    const stored = await storedPlan(client);
    const refused = refusal(engine, stored, options.migrated ?? false);
    if (refused) throw new Error(refused);
    const version = servingVersion(engine);
    const planChanged = stored !== null && stored.hash !== engine.plan.hash;
    await client.query(
      `INSERT INTO clientdb.plan (id, hash, plan, version, snapshot) VALUES (1, $1, $2, $3, $4) ON CONFLICT (id) DO UPDATE SET hash = EXCLUDED.hash, plan = EXCLUDED.plan, version = EXCLUDED.version, snapshot = EXCLUDED.snapshot`,
      [engine.plan.hash, JSON.stringify(engine.plan), version, JSON.stringify(schemaSnapshot(engine.schema))],
    );
    // Other releases' servers resolve this release's clients by it (`SyncEngine.resolveSchema`).
    await client.query(`INSERT INTO clientdb.schemas (id, models) VALUES ($1, $2) ON CONFLICT (id) DO NOTHING`, [engine.schema.id, JSON.stringify(engine.schema.manifest)]);
    if (planChanged) {
      // Tokens computed under the old plan: a viewer's are stored again when it next connects.
      await client.query(`DELETE FROM clientdb.viewer_tokens`);
      const head = await client.query(`UPDATE clientdb.head SET head = head + 1 WHERE id = 1 RETURNING head`);
      await client.query(`INSERT INTO clientdb.log (position, nonce, tenant_id, action) VALUES ($1, $2, '*', $3)`, [
        head.rows[0].head,
        randomBytes(6).toString("base64url"),
        JSON.stringify({ kind: "plan", hash: engine.plan.hash }),
      ]);
      await client.query(`SELECT pg_notify('clientdb_log', '')`);
    }
    await client.query("COMMIT");
    return { statements, planChanged };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  }
}

/** Null when the database serves this engine's schema and access plan; otherwise what is out of date. */
export async function migrationProblem(engine: SyncEngine): Promise<string | null> {
  const stored = await storedPlan(engine.pool);
  if (!stored) return "setup has never run on this database";
  if (stored.version !== servingVersion(engine)) return "the database serves other permission rules or another schema than this process was built with";
  const problems = await setupProblems(engine.setupInput(), engine.pool);
  return problems.length ? problems.join("; ") : null;
}

/** What `runMigrations` would do, read in one read-only transaction. */
export async function planMigrations(engine: SyncEngine, migrations: readonly Migration[]): Promise<MigrationPlan> {
  return engine.withTenant(
    "*",
    async (client) => {
      const applied = (await client.query(`SELECT to_regclass('clientdb.migrations') AS t`)).rows[0].t
        ? new Set((await client.query(`SELECT version FROM clientdb.migrations`)).rows.map((row) => Number(row.version)))
        : new Set<number>();
      const pending = [...migrations].sort((left, right) => left.version - right.version).filter((candidate) => !applied.has(candidate.version));
      const stored = await storedPlan(client);
      const changes = stored?.snapshot ? diffSnapshots(stored.snapshot, schemaSnapshot(engine.schema)) : [];
      const installed = stored !== null;
      const setup = installed ? await setupStatements(engine.setupInput(), client) : await setupStatements(engine.setupInput(), null);
      return {
        firstRun: !installed,
        pending: pending.map((candidate) => ({ version: candidate.version, name: candidate.name ?? null })),
        changes,
        refusal: refusal(engine, stored, pending.length > 0),
        setup: [...new Set(setup.flatMap((statement) => (statement.startsWith("CREATE TRIGGER") ? [/ ON (\S+) /.exec(statement)![1]!] : [])))],
        planChanged: installed && stored.hash !== engine.plan.hash,
        prune: installed ? await prunable(engine, engine.retention) : null,
      };
    },
    "BEGIN READ ONLY",
  );
}

/** Applies pending migrations, then setup (a schema change without a migration is refused on engine-owned tables). */
export async function runMigrations(engine: SyncEngine, migrations: readonly Migration[]): Promise<MigrateResult> {
  const lock = await engine.pool.connect();
  try {
    await lock.query(`SELECT pg_advisory_lock(hashtext('clientdb_migrate'))`);
    await lock.query(`CREATE SCHEMA IF NOT EXISTS clientdb`);
    await lock.query(`CREATE TABLE IF NOT EXISTS clientdb.migrations (version int PRIMARY KEY, name text, applied_at timestamptz NOT NULL DEFAULT now())`);
    // Engine-owned tables exist before the migrations that alter them.
    for (const statement of engine.tables.modelDDL()) await lock.query(statement);
    const done = new Set((await lock.query(`SELECT version FROM clientdb.migrations`)).rows.map((row) => Number(row.version)));
    const applied: number[] = [];
    for (const pending of [...migrations].sort((left, right) => left.version - right.version)) {
      if (done.has(pending.version)) continue;
      const client = await engine.pool.connect();
      try {
        await client.query("BEGIN");
        await client.query(`SELECT set_config('clientdb.tenant', '*', true)`);
        for (const statement of typeof pending.sql === "string" ? [pending.sql] : (pending.sql ?? [])) await client.query(statement);
        await pending.run?.({ client, engine });
        await client.query(`INSERT INTO clientdb.migrations (version, name) VALUES ($1, $2)`, [pending.version, pending.name ?? null]);
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK").catch(() => {});
        throw new Error(`Migration ${pending.version}${pending.name ? ` (${pending.name})` : ""} failed: ${(error as Error).message}`);
      } finally {
        client.release();
      }
      applied.push(pending.version);
    }
    const { planChanged } = await setupDatabase(engine, { migrated: applied.length > 0 });
    engine.markSetUp();
    engine.wake();
    return { applied, planChanged };
  } finally {
    await lock.query(`SELECT pg_advisory_unlock(hashtext('clientdb_migrate'))`).catch(() => {});
    lock.release();
  }
}
