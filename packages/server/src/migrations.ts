import { diffSnapshots, hashString, schemaSnapshot, stableStringify, type SchemaSnapshot } from "@clientdb/schema";
import type { PoolClient } from "pg";
import type { LogAction, SyncEngine } from "./engine";
import { Router } from "./permissions/routing";
import { PgAccess, fromDb } from "./pg/access";
import { tableName } from "./pg/ddl";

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
  readonly viewersRecomputed: boolean;
}

/** Per-model fingerprint of routing, so a permission change re-routes only the affected models. */
function planFingerprint(engine: SyncEngine) {
  const kinds = Object.fromEntries([...engine.plan.kinds.entries()].map(([id, kind]) => [id, kind]));
  const models = Object.fromEntries(Object.keys(engine.schema.meta).map((model) => [model, hashString(stableStringify({ routes: engine.plan.routes[model] ?? null, kinds }))]));
  return { kinds: hashString(stableStringify(kinds)), models };
}

async function emit(client: PoolClient, engine: SyncEngine, tenantId: string, actions: LogAction[]) {
  if (actions.length === 0) return;
  await client.query(`INSERT INTO _clientdb_outbox (tenant_id, client_id, client_tx_id, actions) VALUES ($1, NULL, NULL, $2)`, [tenantId, JSON.stringify(actions)]);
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
    await lock.query(`CREATE TABLE IF NOT EXISTS _clientdb_migrations (version int PRIMARY KEY, name text, applied_at timestamptz NOT NULL DEFAULT now())`);
    await lock.query(`CREATE TABLE IF NOT EXISTS _clientdb_schema (id int PRIMARY KEY, snapshot jsonb NOT NULL, plan jsonb NOT NULL)`);
    const done = new Set((await lock.query(`SELECT version FROM _clientdb_migrations`)).rows.map((r) => Number(r.version)));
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
        await client.query(`INSERT INTO _clientdb_migrations (version, name) VALUES ($1, $2)`, [m.version, m.name ?? null]);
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

    const stored = (await lock.query(`SELECT snapshot, plan FROM _clientdb_schema WHERE id = 1`)).rows[0] as { snapshot: SchemaSnapshot; plan: ReturnType<typeof planFingerprint> } | undefined;
    const snapshot = schemaSnapshot(engine.schema);
    const plan = planFingerprint(engine);
    if (stored) {
      const changes = diffSnapshots(stored.snapshot, snapshot);
      if (changes.length && applied.length === 0) {
        throw new Error(`Schema changed without a migration: ${changes.map((c) => `${c.kind} ${c.model}${"field" in c ? `.${c.field}` : ""}`).join(", ")}`);
      }
    }
    const rerouted = stored ? Object.keys(plan.models).filter((model) => stored.plan.models[model] !== plan.models[model]) : [];
    const viewersRecomputed = !!stored && stored.plan.kinds !== plan.kinds;
    for (const model of rerouted) await reroute(engine, model);
    if (viewersRecomputed) await recomputeViewers(engine);
    for (const model of resyncModels) await engine.resync(model);
    await lock.query(`INSERT INTO _clientdb_schema (id, snapshot, plan) VALUES (1, $1, $2) ON CONFLICT (id) DO UPDATE SET snapshot = EXCLUDED.snapshot, plan = EXCLUDED.plan`, [JSON.stringify(snapshot), JSON.stringify(plan)]);
    engine.wake();
    return { applied, rerouted, viewersRecomputed };
  } finally {
    await lock.query(`SELECT pg_advisory_unlock(hashtext('clientdb_migrate'))`).catch(() => {});
    lock.release();
  }
}

/** Recomputes `_groups` for every row of `model` in keyset batches and emits move-in/move-out actions. */
export async function reroute(engine: SyncEngine, model: string, batchSize = 500): Promise<number> {
  const meta = engine.schema.meta[model]!;
  let after: [string, string] = ["", ""];
  let changed = 0;
  for (;;) {
    const client = await engine.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(`SELECT set_config('clientdb.tenant', '*', true)`);
      const page = await client.query(`SELECT * FROM ${tableName(model)} WHERE (tenant_id, id) > ($1, $2) ORDER BY tenant_id, id LIMIT $3 FOR UPDATE`, [after[0], after[1], batchSize]);
      if (page.rows.length === 0) {
        await client.query("COMMIT");
        return changed;
      }
      const byTenant = new Map<string, Record<string, unknown>[]>();
      for (const record of page.rows) {
        const list = byTenant.get(record.tenant_id) ?? [];
        list.push(record);
        byTenant.set(record.tenant_id, list);
      }
      for (const [tenantId, records] of byTenant) {
        const access = new PgAccess(client, engine.schema, tenantId, false);
        const router = new Router(engine.permissions, engine.plan, access);
        const actions: LogAction[] = [];
        for (const record of records) {
          const row = fromDb(meta, record);
          const groups = engine.plan.routes[model] ? await router.rowGroups(model, row) : [];
          const old = record._groups as string[];
          if (groups.length === old.length && groups.every((g, i) => g === old[i])) continue;
          const [rev] = await access.nextRevs(1);
          await access.setGroups(model, row.id as string, groups, rev!);
          actions.push({ kind: "row", model, id: row.id as string, rev: rev!, op: "upsert", data: row, groups, oldGroups: old });
        }
        changed += actions.length;
        await emit(client, engine, tenantId, actions);
      }
      await client.query("COMMIT");
      const last = page.rows[page.rows.length - 1]!;
      after = [last.tenant_id, last.id];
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
    const viewers = await client.query(`SELECT tenant_id, id FROM ${tableName(viewerModel)} ORDER BY tenant_id, id`);
    await client.query("COMMIT");
    for (const { tenant_id: tenantId, id } of viewers.rows) {
      await client.query("BEGIN");
      await client.query(`SELECT set_config('clientdb.tenant', '*', true)`);
      const router = new Router(engine.permissions, engine.plan, new PgAccess(client, engine.schema, tenantId, false));
      const lock = await client.query(`SELECT groups FROM _clientdb_viewer_groups WHERE tenant_id = $1 AND viewer_id = $2 FOR UPDATE`, [tenantId, id]);
      const old = new Set<string>((lock.rows[0]?.groups as string[] | undefined) ?? []);
      const next = new Set(await router.viewerGroups(id));
      const add = [...next].filter((g) => !old.has(g));
      const remove = [...old].filter((g) => !next.has(g));
      if (add.length || remove.length) {
        await client.query(`INSERT INTO _clientdb_viewer_groups (tenant_id, viewer_id, groups) VALUES ($1, $2, $3) ON CONFLICT (tenant_id, viewer_id) DO UPDATE SET groups = EXCLUDED.groups`, [tenantId, id, [...next].sort()]);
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
