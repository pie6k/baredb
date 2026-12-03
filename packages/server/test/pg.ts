import pg from "pg";
import type { AnySchema } from "@clientdb/schema";
import { createEngine, type EngineOptions, type Permissions, type SyncEngine } from "@clientdb/server";

export const PG_URL = process.env.CLIENTDB_TEST_PG;
export const describePg = PG_URL ? (await import("vitest")).describe : (await import("vitest")).describe.skip;

/** A fresh database per call so test files and cases never share state. */
export async function freshEngine<S extends AnySchema>(
  schema: S,
  permissions: Permissions<any>,
  extra: Partial<EngineOptions> = {},
): Promise<{ engine: SyncEngine<S>; pool: pg.Pool; close(): Promise<void>; another(permissions: Permissions<any>, extra?: Partial<EngineOptions>): SyncEngine<S> }> {
  const name = `clientdb_t_${Math.random().toString(36).slice(2, 10)}`;
  const admin = new pg.Client({ connectionString: PG_URL });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${name}`);
  await admin.end();
  const url = new URL(PG_URL!);
  url.pathname = `/${name}`;
  const pool = new pg.Pool({ connectionString: url.toString(), max: 8 });
  const engine = createEngine({ schema, permissions, database: pool, ...extra });
  await engine.migrate();
  await engine.start();
  const others: SyncEngine[] = [];
  return {
    engine,
    pool,
    another(nextPermissions, nextExtra = {}) {
      const other = createEngine({ schema, permissions: nextPermissions, database: pool, ...nextExtra });
      others.push(other);
      return other;
    },
    async close() {
      for (const other of others) await other.stop();
      await engine.stop();
      await pool.end();
      const cleanup = new pg.Client({ connectionString: PG_URL });
      await cleanup.connect();
      await cleanup.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
      await cleanup.end();
    },
  };
}
