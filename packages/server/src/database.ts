import pg from "pg";
import type { Pool } from "pg";

let reported = false;

const serverless = () => {
  const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env ?? {};
  return !!(env.VERCEL || env.AWS_LAMBDA_FUNCTION_NAME || env.NETLIFY || env.FUNCTIONS_WORKER_RUNTIME);
};

/** Is this a `pg.Pool` (rather than a connection string)? */
export function isPool(value: unknown): value is Pool {
  return typeof value === "object" && value !== null && typeof (value as Pool).connect === "function" && typeof (value as Pool).query === "function";
}

/**
 * The engine's pool: the one given, one opened from a URL, or one from `DATABASE_URL` (logged once, so
 * it's never a mystery which database the engine talks to). Serverless hosts get a small pool.
 */
export function openDatabase(database: string | Pool | undefined): { pool: Pool; owned: boolean; url: string | null } {
  if (isPool(database)) return { pool: database, owned: false, url: null };
  let url = database;
  if (url === undefined) {
    url = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env?.DATABASE_URL;
    if (!url) throw new Error("createEngine: pass `database` (a Postgres URL or a pg.Pool), or set DATABASE_URL");
    if (!reported) {
      reported = true;
      console.info("clientdb: connecting to the database in DATABASE_URL");
    }
  }
  return { pool: new pg.Pool({ connectionString: url, max: serverless() ? 5 : 10 }), owned: true, url };
}

/** Connection strings that go through a transaction pooler (PgBouncer, Neon's `-pooler` hosts, Supabase's 6543). */
export function looksPooled(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.hostname.includes("-pooler") || parsed.port === "6432" || parsed.port === "6543" || parsed.searchParams.get("pgbouncer") === "true";
  } catch {
    return false;
  }
}
