import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import pg from "pg";
import { afterEach, expect, it, vi } from "vitest";
import { issuesSchema } from "@clientdb/fixtures";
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

  it("`clientdb migrate <module>` migrates the module's engine, prints the result and exits", async () => {
    const database = await freshDatabase();
    const root = fileURLToPath(new URL("../../..", import.meta.url));
    const { stdout } = await run(process.execPath, ["packages/server/bin/clientdb.mjs", "migrate", "packages/server/test/fixtures/cliEngine.ts"], {
      cwd: root,
      env: { ...process.env, CLIENTDB_CLI_DATABASE: database, NODE_ENV: "production" },
    });
    expect(stdout).toMatch(/clientdb: migrated \(applied nothing · rerouted nothing · reconciled nothing\)/);
    const client = new pg.Client({ connectionString: database });
    await client.connect();
    expect((await client.query(`SELECT count(*)::int AS n FROM clientdb_schema`)).rows[0].n).toBe(1);
    await client.end();
  });
});
