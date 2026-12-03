import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import pg from "pg";
import { afterEach, expect, it, vi } from "vitest";
import { issuesSchema } from "@clientdb/fixtures";
import { generateId } from "@clientdb/schema";
import { createEngine } from "@clientdb/server";
import { issuesPermissions } from "./issuesPermissions";
import { describePg, PG_URL } from "./pg";

const run = promisify(execFile);
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function freshDatabase(): Promise<string> {
  const name = `clientdb_lc_${Math.random().toString(36).slice(2, 10)}`;
  const admin = new pg.Client({ connectionString: PG_URL });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${name}`);
  await admin.end();
  cleanups.push(async () => {
    const cleanup = new pg.Client({ connectionString: PG_URL });
    await cleanup.connect();
    await cleanup.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
    await cleanup.end();
  });
  const url = new URL(PG_URL!);
  url.pathname = `/${name}`;
  return url.toString();
}

it("opens the database lazily and explains a missing one", () => {
  const previous = process.env.DATABASE_URL;
  delete process.env.DATABASE_URL;
  try {
    const engine = createEngine({ schema: issuesSchema, permissions: issuesPermissions });
    expect(() => engine.pool).toThrow(/pass `database` \(a Postgres URL or a pg\.Pool\), or set DATABASE_URL/);
  } finally {
    if (previous !== undefined) process.env.DATABASE_URL = previous;
  }
});

it("refuses to migrate through a transaction pooler without DIRECT_URL", async () => {
  const engine = createEngine({ schema: issuesSchema, permissions: issuesPermissions, database: "postgres://app@db-pooler.example.com:6432/app" });
  await expect(engine.migrate()).rejects.toThrow(/needs a direct database connection.*DIRECT_URL/);
});

describePg("engine lifecycle", () => {
  it("falls back to DATABASE_URL (logged once), and close() ends the pool it opened", async () => {
    const database = await freshDatabase();
    const previous = process.env.DATABASE_URL;
    process.env.DATABASE_URL = database;
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    try {
      const engine = createEngine({ schema: issuesSchema, permissions: issuesPermissions });
      await engine.migrate();
      await engine.close();
      const again = createEngine({ schema: issuesSchema, permissions: issuesPermissions });
      await again.migrate();
      await again.close();
      expect(info.mock.calls.filter(([message]) => String(message).includes("DATABASE_URL")).length).toBeLessThanOrEqual(1);
    } finally {
      info.mockRestore();
      if (previous === undefined) delete process.env.DATABASE_URL;
      else process.env.DATABASE_URL = previous;
    }
  });

  it("`clientdb migrate <module>` migrates the module's engine, prunes, prints the results and exits", async () => {
    const database = await freshDatabase();
    const { stdout } = await migrateCli(database);
    expect(stdout).toContain("clientdb: migrated (applied 1 · rerouted nothing · reconciled nothing)\n");
    expect(stdout).toContain("clientdb: pruned (0 log entries · 0 transaction ids · archived nothing)\n");
    const client = new pg.Client({ connectionString: database });
    await client.connect();
    expect((await client.query(`SELECT id FROM clientdb_schema ORDER BY id`)).rows.map((row) => row.id)).toEqual([1, 2]);
    await client.end();
  });

  it("`clientdb migrate <module> --dry-run` prints what migrate would do and changes nothing", async () => {
    const database = await freshDatabase();
    const client = new pg.Client({ connectionString: database });
    await client.connect();
    cleanups.push(() => client.end());
    const tables = async () => {
      return (await client.query(`SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename`)).rows.map((row) => row.tablename as string);
    };

    const first = await migrateCli(database, "--dry-run");
    expect(first.stdout).toBe("clientdb: dry run, nothing applied (first run · would apply 1 (issue-title) · schema changes nothing · would reroute nothing · would adopt nothing · would prune 0 log entries, 0 transaction ids, archived nothing)\n");
    expect(await tables()).toEqual([]);

    await migrateCli(database);
    const engine = createEngine({ schema: issuesSchema, permissions: issuesPermissions, database });
    cleanups.push(() => engine.close());
    for (const name of ["Alice", "Bob", "Cara"]) {
      const id = generateId();
      await engine.systemWrite([{ type: "create", model: "user", id, data: { id, name } }]);
    }
    await engine.sequenceNow();
    await client.query(`UPDATE clientdb_log SET created_at = now() - interval '60 days'`);
    const before = { tables: await tables(), log: (await client.query(`SELECT count(*)::int AS n FROM clientdb_log`)).rows[0].n };
    const again = await migrateCli(database, "--dry-run");
    expect(again.stdout).toBe("clientdb: dry run, nothing applied (would apply nothing · schema changes nothing · would reroute nothing · would adopt nothing · would prune 1 log entries, 0 transaction ids, archived nothing)\n");
    expect({ tables: await tables(), log: (await client.query(`SELECT count(*)::int AS n FROM clientdb_log`)).rows[0].n }).toEqual(before);
    expect(before.log).toBe(3);
  });
});

async function migrateCli(database: string, ...flags: string[]) {
  const root = fileURLToPath(new URL("../../..", import.meta.url));
  return run(process.execPath, ["packages/server/bin/clientdb.mjs", "migrate", "packages/server/test/fixtures/cliEngine.ts", ...flags], {
    cwd: root,
    env: { ...process.env, CLIENTDB_CLI_DATABASE: database, NODE_ENV: "production" },
  });
}
