import { diffSnapshots, hashString, schemaSnapshot, snapshotShapeHash, stableStringify, type SchemaSnapshot } from "@clientdb/schema";
import type { PoolClient } from "pg";
import type { LogAction, SyncEngine } from "./engine";
import { Router } from "./permissions/routing";
import { PgAccess } from "./pg/access";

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
  readonly run?: (ctx: MigrationContext) => Promise<void>;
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

/**
 * Null when the database was migrated for this schema and access plan; otherwise what is out of date.
 * Serving an unmigrated plan would compute viewer groups that no stored row carries yet.
 */
export async function migrationProblem(engine: SyncEngine): Promise<string | null> {
  const exists = await engine.pool.query(`SELECT to_regclass('clientdb_schema') AS t`);
  if (!exists.rows[0].t) return "engine.migrate() has never run on this database";
  const stored = (await engine.pool.query(`SELECT snapshot, plan FROM clientdb_schema WHERE id = 1`)).rows[0] as { snapshot: SchemaSnapshot; plan: ReturnType<typeof planFingerprint> } | undefined;
  if (!stored) return "engine.migrate() has never run on this database";
  const plan = planFingerprint(engine);
  const models = Object.keys(plan.models).filter((model) => stored.plan.models?.[model] !== plan.models[model]);
  if (models.length || stored.plan.kinds !== plan.kinds) {
    return `the permission rules changed since the last engine.migrate() (${models.length ? `models: ${models.join(", ")}` : "group kinds"})`;
  }
  const changes = diffSnapshots(stored.snapshot, schemaSnapshot(engine.schema));
  if (changes.length) return `the schema changed since the last engine.migrate() (${changes.map((c) => `${c.kind} ${c.model}${"field" in c ? `.${c.field}` : ""}`).join(", ")})`;
  return null;
}

async function emit(client: PoolClient, engine: SyncEngine, tenantId: string, actions: LogAction[]) {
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
    const done = new Set((await lock.query(`SELECT version FROM clientdb_migrations`)).rows.map((r) => Number(r.version)));
    const applied: number[] = [];
    const resyncModels = new Set<string>();
    for (const m of [...migrations].sort((a, b) => a.version - b.version)) {
      if (done.has(m.version)) continue;
      const client = await engine.pool.connect();
      try {
        await client.query("BEGIN");
        await client.query(`SELECT set_config('clientdb.tenant', '*', true)`);
        for (const statement of typeof m.sql === "string" ? [m.sql] : (m.sql ?? [])) await client.query(statement);
        await m.run?.({ client, engine });
        await client.query(`INSERT INTO clientdb_migrations (version, name) VALUES ($1, $2)`, [m.version, m.name ?? null]);
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK").catch(() => {});
        throw new Error(`Migration ${m.version}${m.name ? ` (${m.name})` : ""} failed: ${(error as Error).message}`);
      } finally {
        client.release();
      }
      applied.push(m.version);
      for (const model of m.resync ?? []) resyncModels.add(model);
    }

    const stored = (await lock.query(`SELECT snapshot, plan FROM clientdb_schema WHERE id = 1`)).rows[0] as { snapshot: SchemaSnapshot; plan: ReturnType<typeof planFingerprint> } | undefined;
    const snapshot = schemaSnapshot(engine.schema);
    const plan = planFingerprint(engine);
    // With external tables the schema belongs to the app's migrations (e.g. `prisma migrate`), not to ours.
    if (stored && engine.tables.kind !== "external") {
      const changes = diffSnapshots(stored.snapshot, snapshot);
      if (changes.length && applied.length === 0) {
        throw new Error(`Schema changed without a migration: ${changes.map((c) => `${c.kind} ${c.model}${"field" in c ? `.${c.field}` : ""}`).join(", ")}`);
      }
    }
    // External tables (e.g. Prisma's) hold rows written outside the engine (before it existed, seeds, admin
    // tools): every run adopts rows that have no routing metadata yet; models whose shape or access plan
    // changed are re-routed as a whole.
    const external = engine.tables.kind === "external";
    const rerouted = Object.keys(plan.models).filter((model) => {
      if (!stored) return external && !!engine.plan.routes[model];
      return stored.plan.models[model] !== plan.models[model] || (external && snapshotShapeHash(stored.snapshot, model) !== snapshotShapeHash(snapshot, model));
    });
    const adopted: Record<string, number> = {};
    if (external) {
      for (const model of Object.keys(engine.plan.routes)) {
        const n = await engine.tables.countUntracked(lock, model);
        if (n > 0) adopted[model] = n;
      }
    }
    const viewersRecomputed = !!stored && stored.plan.kinds !== plan.kinds;
    for (const model of rerouted) await reroute(engine, model);
    for (const model of Object.keys(adopted)) if (!rerouted.includes(model)) await reroute(engine, model, 500, { untracked: true });
    if (external && (rerouted.length || Object.keys(adopted).length)) await engine.pool.query(`ANALYZE clientdb_row`);
    if (viewersRecomputed) await recomputeViewers(engine);
    for (const model of resyncModels) await engine.resync(model);
    await lock.query(`INSERT INTO clientdb_schema (id, snapshot, plan) VALUES (1, $1, $2) ON CONFLICT (id) DO UPDATE SET snapshot = EXCLUDED.snapshot, plan = EXCLUDED.plan`, [JSON.stringify(snapshot), JSON.stringify(plan)]);
    engine.markMigrated();
    engine.wake();
    const reconciled: Record<string, number> = { ...adopted };
    if (external) for (const [model, n] of Object.entries(await engine.reconcile())) reconciled[model] = (reconciled[model] ?? 0) + n;
    return { applied, rerouted, reconciled, viewersRecomputed };
  } finally {
    await lock.query(`SELECT pg_advisory_unlock(hashtext('clientdb_migrate'))`).catch(() => {});
    lock.release();
  }
}

/**
 * Recomputes `_groups` for every row of `model` (or, with `untracked`, only rows without metadata) in keyset
 * batches and emits move-in/move-out actions.
 */
export async function reroute(engine: SyncEngine, model: string, batchSize = 500, options: { untracked?: boolean } = {}): Promise<number> {
  let after: { tenantId: string; id: string } | null = null;
  let changed = 0;
  for (;;) {
    const client = await engine.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(`SELECT set_config('clientdb.tenant', '*', true)`);
      const page = await engine.tables.page(client, model, after, batchSize, { forUpdate: true, untracked: options.untracked });
      if (page.length === 0) {
        await client.query("COMMIT");
        return changed;
      }
      const byTenant = new Map<string, typeof page>();
      for (const record of page) byTenant.set(record.tenantId, [...(byTenant.get(record.tenantId) ?? []), record]);
      for (const [tenantId, records] of byTenant) {
        const access = new PgAccess(client, engine.schema, tenantId, false, engine.tables);
        const router = new Router(engine.permissions, engine.plan, access);
        const changes: { record: (typeof records)[number]; groups: string[] }[] = [];
        for (const record of records) {
          const groups = engine.plan.routes[model] ? await router.rowGroups(model, record.row) : [];
          const old = record.groups;
          // Rows without metadata (adopted from existing tables) always get it written.
          if (record.revision > 0 && groups.length === old.length && groups.every((g, i) => g === old[i])) continue;
          changes.push({ record, groups });
        }
        const revisions = await access.nextRevisions(changes.length);
        await engine.tables.setMetaMany(client, tenantId, model, changes.map(({ record, groups }, i) => ({ id: record.id, row: record.row, revision: revisions[i]!, groups })));
        const actions: LogAction[] = changes.map(({ record, groups }, i) => ({
          kind: "row",
          model,
          id: record.id,
          revision: revisions[i]!,
          type: "upsert",
          data: record.row,
          groups,
          oldGroups: record.groups,
        }));
        changed += actions.length;
        await emit(client, engine, tenantId, actions);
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
      viewers.push(...page.map((r) => ({ tenantId: r.tenantId, id: r.id })));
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
      const add = [...next].filter((g) => !old.has(g));
      const remove = [...old].filter((g) => !next.has(g));
      if (add.length || remove.length) {
        await client.query(`INSERT INTO clientdb_viewer_groups (tenant_id, viewer_id, groups) VALUES ($1, $2, $3) ON CONFLICT (tenant_id, viewer_id) DO UPDATE SET groups = EXCLUDED.groups`, [tenantId, id, [...next].sort()]);
        await emit(client, engine, tenantId, [{ kind: "groups", viewerId: id, add, remove }]);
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
