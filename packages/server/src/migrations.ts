import { diffSnapshots, hashString, schemaSnapshot, snapshotShapeHash, stableStringify, type SchemaChange, type SchemaSnapshot } from "@clientdb/schema";
import type { PoolClient } from "pg";
import { upsertAction, type LogAction, type SyncEngine } from "./engine";
import { Router, UNROUTED, sameRouting, type Routing } from "./permissions/routing";
import { PgAccess } from "./pg/access";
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
  /** Models whose rows changed in bulk: clients get per-row actions or a model invalidation (see `resync`). */
  readonly resync?: readonly string[];
}

export function migration(version: number, definition: Omit<Migration, "version">): Migration {
  return { version, ...definition };
}

export interface MigrateResult {
  readonly applied: number[];
  readonly rerouted: string[];
  /**
   * Rows per model this run synced because they were written outside clientdb and never captured: adopted
   * (no sync metadata yet) or changed/deleted since (see `engine.reconcile()`). Always `{}` on engine-owned tables.
   */
  readonly reconciled: Readonly<Record<string, number>>;
  readonly viewersRecomputed: boolean;
}

/** What `migrate()` would do now (`clientdb migrate --dry-run`), read without writing anything. */
export interface MigrationPlan {
  /** Whether `migrate()` has never run on this database. */
  readonly firstRun: boolean;
  /** Migrations not applied yet. */
  readonly pending: readonly { readonly version: number; readonly name: string | null }[];
  /** Models and fields added, removed or changed since the last run. */
  readonly changes: readonly SchemaChange[];
  /** Why `migrate()` would refuse to run, or null. */
  readonly refusal: string | null;
  /** Models whose rows get new routing groups (their rules or shape changed). */
  readonly rerouted: readonly string[];
  /** Rows written outside clientdb and never tracked, per model, which `migrate()` adopts (external tables). */
  readonly untracked: Readonly<Record<string, number>>;
  /** Whether every viewer's groups are recomputed (group kinds changed, or rows are adopted). */
  readonly viewersRecomputed: boolean;
  /** Models resynced by pending migrations (`resync`). */
  readonly resync: readonly string[];
  /** Capture triggers against the schema's models (external tables; see `engine.captureDrift()`). */
  readonly triggers: { readonly missing: readonly string[]; readonly unmapped: readonly string[] };
  /** What `engine.prune()` would delete; null without `retention`. */
  readonly prune: PruneResult | null;
}

type PlanFingerprint = ReturnType<typeof planFingerprint>;

interface StoredState {
  readonly snapshot: SchemaSnapshot;
  readonly plan: PlanFingerprint;
}

/** The schema and access plan the last `migrate()` recorded; null when it never ran. */
async function storedState(q: Queryable): Promise<StoredState | null> {
  const exists = await q.query(`SELECT to_regclass('clientdb_schema') AS t`);
  if (!exists.rows[0].t) return null;
  return ((await q.query(`SELECT snapshot, plan FROM clientdb_schema WHERE id = 1`)).rows[0] as StoredState | undefined) ?? null;
}

const describeChanges = (changes: readonly SchemaChange[]) => changes.map((change) => `${change.kind} ${change.model}${"field" in change ? `.${change.field}` : ""}`).join(", ");

/** What changed since `stored`: schema changes, models to re-route, and whether viewer groups need recomputing. */
function compare(engine: SyncEngine, stored: StoredState | null) {
  const snapshot = schemaSnapshot(engine.schema);
  const plan = planFingerprint(engine);
  const external = engine.tables.kind === "external";
  const changes = stored ? diffSnapshots(stored.snapshot, snapshot) : [];
  // External tables hold rows written before the engine existed: the first run routes every synced model. Later,
  // models whose shape or access plan changed are re-routed as a whole.
  const rerouted = Object.keys(plan.models).filter((model) => {
    if (!stored) return external && engine.syncs(model);
    return stored.plan.models[model] !== plan.models[model] || (external && snapshotShapeHash(stored.snapshot, model) !== snapshotShapeHash(snapshot, model));
  });
  return { snapshot, plan, changes, rerouted, viewersRecomputed: !!stored && stored.plan.kinds !== plan.kinds };
}

/** With engine-owned tables a schema change needs a migration; external tables (e.g. Prisma's) belong to the app's own. */
function refusal(engine: SyncEngine, changes: readonly SchemaChange[], pending: number): string | null {
  if (engine.tables.kind === "external" || changes.length === 0 || pending > 0) return null;
  return `Schema changed without a migration: ${describeChanges(changes)}`;
}

async function untrackedRows(engine: SyncEngine, q: Queryable): Promise<Record<string, number>> {
  return Object.fromEntries((await engine.untracked(q)).map(({ model, rows }) => [model, rows]));
}

/** What `runMigrations` would do, read in one read-only transaction. */
export async function planMigrations(engine: SyncEngine, migrations: readonly Migration[]): Promise<MigrationPlan> {
  return engine.withTenant(
    "*",
    async (client) => {
      const applied = (await client.query(`SELECT to_regclass('clientdb_migrations') AS t`)).rows[0].t
        ? new Set((await client.query(`SELECT version FROM clientdb_migrations`)).rows.map((row) => Number(row.version)))
        : new Set<number>();
      const pending = [...migrations].sort((left, right) => left.version - right.version).filter((candidate) => !applied.has(candidate.version));
      const stored = await storedState(client);
      const { changes, rerouted, viewersRecomputed } = compare(engine, stored);
      const installed = !!(await client.query(`SELECT to_regclass('clientdb_log') AS t`)).rows[0].t;
      const untracked = installed ? await untrackedRows(engine, client) : {};
      const pruning = engine.retention.log !== null || engine.retention.archived !== null;
      return {
        firstRun: stored === null,
        pending: pending.map((candidate) => ({ version: candidate.version, name: candidate.name ?? null })),
        changes,
        refusal: refusal(engine, changes, pending.length),
        rerouted,
        untracked,
        viewersRecomputed: viewersRecomputed || Object.keys(untracked).length > 0,
        resync: [...new Set(pending.flatMap((candidate) => candidate.resync ?? []))],
        triggers: await engine.captureDrift(client),
        prune: !pruning ? null : installed ? await prunable(engine, engine.retention) : { logEntries: 0, transactions: 0, archived: {}, archivedKept: {} },
      };
    },
    "BEGIN READ ONLY",
  );
}

/**
 * Per-model fingerprint of routing: a model's routes plus the group kinds those routes use, so a changed
 * rule or group kind re-routes only the models that use it.
 */
export function planFingerprint(engine: SyncEngine) {
  const kinds = Object.fromEntries([...engine.plan.kinds.entries()].map(([id, kind]) => [id, kind]));
  const models = Object.fromEntries(
    Object.keys(engine.schema.meta).map((model) => {
      const routes = engine.plan.routes[model] ?? null;
      const fields = engine.plan.fieldRoutes[model];
      const all = [...(routes ?? []), ...Object.values(fields ?? {}).flat()];
      const used = Object.fromEntries([...new Set(all.map((route) => route.kind))].sort().map((id) => [id, kinds[id]]));
      return [model, hashString(stableStringify(fields ? { routes, fields, kinds: used } : { routes, kinds: used }))];
    }),
  );
  return { kinds: hashString(stableStringify(kinds)), models };
}

/** Identifies the schema and access plan an engine serves; `migrate()` records it before re-routing. */
export function servingVersion(engine: SyncEngine): string {
  return hashString(stableStringify({ plan: planFingerprint(engine), schema: schemaSnapshot(engine.schema) }));
}

/**
 * Switches the database to this engine's schema and access plan. Writes routing with another plan hold the plan
 * lock until they commit (`assertServingPlan`), so this waits for them; the re-routing that follows sees their rows,
 * and later ones refuse.
 */
async function switchServingPlan(engine: SyncEngine, snapshot: SchemaSnapshot, plan: PlanFingerprint) {
  const client = await engine.pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(`SELECT pg_advisory_xact_lock(hashtext('clientdb_plan'))`);
    await client.query(`INSERT INTO clientdb_schema (id, snapshot, plan) VALUES (2, $1, $2) ON CONFLICT (id) DO UPDATE SET snapshot = EXCLUDED.snapshot, plan = EXCLUDED.plan`, [
      JSON.stringify(snapshot),
      JSON.stringify({ ...plan, version: servingVersion(engine) }),
    ]);
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

/**
 * Null when the database was migrated for this schema and access plan; otherwise what is out of date.
 * Serving an unmigrated plan would compute viewer groups that no stored row carries yet.
 */
export async function migrationProblem(engine: SyncEngine): Promise<string | null> {
  const stored = await storedState(engine.pool);
  if (!stored) return "engine.migrate() has never run on this database";
  const plan = planFingerprint(engine);
  const models = Object.keys(plan.models).filter((model) => stored.plan.models?.[model] !== plan.models[model]);
  if (models.length || stored.plan.kinds !== plan.kinds) {
    return `the permission rules changed since the last engine.migrate() (${models.length ? `models: ${models.join(", ")}` : "group kinds"})`;
  }
  const changes = diffSnapshots(stored.snapshot, schemaSnapshot(engine.schema));
  if (changes.length) return `the schema changed since the last engine.migrate() (${describeChanges(changes)})`;
  return null;
}

async function emit(client: PoolClient, tenantId: string, actions: LogAction[]) {
  if (actions.length === 0) return;
  await client.query(`INSERT INTO clientdb_outbox (tenant_id, client_id, client_transaction_id, actions) VALUES ($1, NULL, NULL, $2)`, [tenantId, JSON.stringify(actions)]);
}

/**
 * Applies pending migrations, refuses a schema change without one, and re-routes models whose compiled
 * access plan changed (permission changes), emitting the resulting access deltas through the log.
 */
export async function runMigrations(engine: SyncEngine, migrations: readonly Migration[]): Promise<MigrateResult> {
  await engine.install();
  const lock = await engine.pool.connect();
  try {
    await lock.query(`SELECT pg_advisory_lock(hashtext('clientdb_migrate'))`);
    await lock.query(`CREATE TABLE IF NOT EXISTS clientdb_migrations (version int PRIMARY KEY, name text, applied_at timestamptz NOT NULL DEFAULT now())`);
    await lock.query(`CREATE TABLE IF NOT EXISTS clientdb_schema (id int PRIMARY KEY, snapshot jsonb NOT NULL, plan jsonb NOT NULL)`);
    const done = new Set((await lock.query(`SELECT version FROM clientdb_migrations`)).rows.map((row) => Number(row.version)));
    const applied: number[] = [];
    const resyncModels = new Set<string>();
    for (const pending of [...migrations].sort((left, right) => left.version - right.version)) {
      if (done.has(pending.version)) continue;
      const client = await engine.pool.connect();
      try {
        await client.query("BEGIN");
        await client.query(`SELECT set_config('clientdb.tenant', '*', true)`);
        for (const statement of typeof pending.sql === "string" ? [pending.sql] : (pending.sql ?? [])) await client.query(statement);
        await pending.run?.({ client, engine });
        await client.query(`INSERT INTO clientdb_migrations (version, name) VALUES ($1, $2)`, [pending.version, pending.name ?? null]);
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK").catch(() => {});
        throw new Error(`Migration ${pending.version}${pending.name ? ` (${pending.name})` : ""} failed: ${(error as Error).message}`);
      } finally {
        client.release();
      }
      applied.push(pending.version);
      for (const model of pending.resync ?? []) resyncModels.add(model);
    }

    const { snapshot, plan, changes, rerouted, viewersRecomputed: kindsChanged } = compare(engine, await storedState(lock));
    const refused = refusal(engine, changes, applied.length);
    if (refused) throw new Error(refused);
    await switchServingPlan(engine, snapshot, plan);
    const adopted = await untrackedRows(engine, lock);
    for (const model of rerouted) await reroute(engine, model);
    for (const model of Object.keys(adopted)) if (!rerouted.includes(model)) await reroute(engine, model, 500, { untracked: true });
    if (engine.tables.kind === "external" && (rerouted.length || Object.keys(adopted).length)) await engine.pool.query(`ANALYZE clientdb_row`);
    // Adopted rows can be memberships the stored viewer groups never saw: without recording them now, the
    // first change to such a membership would compute its delta from groups that were never stored.
    const viewersRecomputed = kindsChanged || Object.keys(adopted).length > 0;
    if (viewersRecomputed) await recomputeViewers(engine);
    for (const model of resyncModels) await engine.resync(model);
    await lock.query(`INSERT INTO clientdb_schema (id, snapshot, plan) VALUES (1, $1, $2) ON CONFLICT (id) DO UPDATE SET snapshot = EXCLUDED.snapshot, plan = EXCLUDED.plan`, [JSON.stringify(snapshot), JSON.stringify(plan)]);
    engine.markMigrated();
    engine.wake();
    const reconciled: Record<string, number> = { ...adopted };
    for (const [model, rows] of Object.entries(await engine.reconcile())) reconciled[model] = (reconciled[model] ?? 0) + rows;
    return { applied, rerouted, reconciled, viewersRecomputed };
  } finally {
    await lock.query(`SELECT pg_advisory_unlock(hashtext('clientdb_migrate'))`).catch(() => {});
    lock.release();
  }
}

/**
 * Recomputes the routing of every row of `model` (or, with `untracked`, only rows without metadata) in keyset
 * batches and emits move-in/move-out actions.
 */
export async function reroute(engine: SyncEngine, model: string, batchSize = 500, options: { untracked?: boolean } = {}): Promise<number> {
  let after: { tenantId: string; id: string } | null = null;
  let changed = 0;
  for (;;) {
    const client = await engine.pool.connect();
    try {
      await client.query("BEGIN");
      // The planner expects few untracked rows and costs the page as a whole-table scan, which turns on JIT
      // compilation that takes longer than the page itself.
      await client.query(`SELECT set_config('clientdb.tenant', '*', true), set_config('jit', 'off', true)`);
      const page = await engine.tables.page(client, model, after, batchSize, { forUpdate: true, untracked: options.untracked });
      if (page.length === 0) {
        await client.query("COMMIT");
        return changed;
      }
      const byTenant = new Map<string, typeof page>();
      for (const record of page) {
        const records = byTenant.get(record.tenantId);
        if (records) records.push(record);
        else byTenant.set(record.tenantId, [record]);
      }
      for (const [tenantId, records] of byTenant) {
        const access = new PgAccess(client, engine.schema, tenantId, false, engine.tables);
        const router = new Router(engine.permissions, engine.plan, access);
        const changes: { record: (typeof records)[number]; routing: Routing }[] = [];
        if (engine.syncs(model)) await router.prefetch(model, records.map((record) => record.row));
        for (const record of records) {
          const routing = engine.syncs(model) ? await router.route(model, record.row) : UNROUTED;
          // Rows without metadata (adopted from existing tables) always get it written.
          if (record.revision > 0 && sameRouting(routing, record)) continue;
          changes.push({ record, routing });
        }
        const revisions = await access.nextRevisions(changes.length);
        await engine.tables.setMetaMany(client, tenantId, model, changes.map(({ record, routing }, index) => ({ id: record.id, row: record.row, revision: revisions[index]!, ...routing })));
        const actions = changes.map(({ record, routing }, index) => upsertAction(model, record.id, revisions[index]!, record.row, routing, record.groups));
        changed += actions.length;
        if (engine.syncs(model)) await emit(client, tenantId, actions);
      }
      await client.query("COMMIT");
      const last = page[page.length - 1]!;
      after = { tenantId: last.tenantId, id: last.id };
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    } finally {
      client.release();
    }
    engine.wake();
  }
}

/** Recomputes every viewer's groups (group kinds changed) and emits group deltas. */
export async function recomputeViewers(engine: SyncEngine): Promise<void> {
  const viewerModel = engine.permissions.viewerModel;
  const client = await engine.pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(`SELECT set_config('clientdb.tenant', '*', true)`);
    const viewers: { tenantId: string; id: string }[] = [];
    let after: { tenantId: string; id: string } | null = null;
    for (;;) {
      const page = await engine.tables.page(client, viewerModel, after, 1000, {});
      if (page.length === 0) break;
      viewers.push(...page.map((record) => ({ tenantId: record.tenantId, id: record.id })));
      after = viewers[viewers.length - 1]!;
    }
    await client.query("COMMIT");
    for (const { tenantId, id } of viewers) {
      await client.query("BEGIN");
      await client.query(`SELECT set_config('clientdb.tenant', '*', true)`);
      const router = new Router(engine.permissions, engine.plan, new PgAccess(client, engine.schema, tenantId, false, engine.tables));
      const lock = await client.query(`SELECT groups FROM clientdb_viewer_groups WHERE tenant_id = $1 AND viewer_id = $2 FOR UPDATE`, [tenantId, id]);
      const old = new Set<string>((lock.rows[0]?.groups as string[] | undefined) ?? []);
      const next = new Set(await router.viewerGroups(id));
      const add = [...next].filter((group) => !old.has(group));
      const remove = [...old].filter((group) => !next.has(group));
      if (add.length || remove.length) {
        await client.query(`INSERT INTO clientdb_viewer_groups (tenant_id, viewer_id, groups) VALUES ($1, $2, $3) ON CONFLICT (tenant_id, viewer_id) DO UPDATE SET groups = EXCLUDED.groups`, [tenantId, id, [...next].sort()]);
        await emit(client, tenantId, [{ kind: "groups", viewerId: id, add, remove }]);
      }
      await client.query("COMMIT");
    }
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}
