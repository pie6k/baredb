import { readFileSync, readdirSync } from "node:fs";
import { performance } from "node:perf_hooks";
import pg from "pg";
import { declareClaim } from "@clientdb/schema";
import { createEngine, defineModelRules, definePermissions, type SyncEngine } from "@clientdb/server";
import { fromPrisma } from "@clientdb/prisma";

/**
 * What clientdb's capture triggers cost the database (`yarn bench:triggers`), on a Screen Studio-shaped
 * `ActiveDevice` table (upserted on every app activation). Modes (`MODES`, default all):
 *   none     no triggers
 *   capture  the capture triggers (`engine.setup()`), nothing draining the queue
 *   engine   the triggers and the engine running (`engine.start()`: drains, routes, writes the log)
 * Requires CLIENTDB_TEST_PG.
 */
const PG_URL = process.env.CLIENTDB_TEST_PG!;
const USERS = Number(process.env.USERS ?? 20_000);
const DEVICES = Number(process.env.DEVICES ?? 60_000);
const SINGLE = Number(process.env.SINGLE ?? 2_000);
const CONCURRENCY = Number(process.env.CONCURRENCY ?? 16);
const SECONDS = Number(process.env.SECONDS ?? 8);
const BULK = Number(process.env.BULK ?? 10_000);
const MODES = (process.env.MODES ?? "none,capture,engine").split(",");

const scalar = { kind: "scalar", isList: false, isRequired: true, isId: false, isUnique: false, isUpdatedAt: false, hasDefaultValue: false, default: null, dbName: null, nativeType: null, relationName: null, relationFromFields: null, relationToFields: null };
const datamodel = {
  models: [
    {
      name: "User", dbName: null, primaryKey: null,
      fields: [{ ...scalar, name: "id", type: "String", isId: true }, { ...scalar, name: "email", type: "String" }, { ...scalar, kind: "object", name: "licenseKeys", type: "LicenseKey", isList: true, relationName: "LicenseKeyToUser", relationFromFields: [], relationToFields: [] }],
    },
    {
      name: "LicenseKey", dbName: null, primaryKey: null,
      fields: [
        { ...scalar, name: "id", type: "String", isId: true },
        { ...scalar, name: "userId", type: "String" },
        { ...scalar, name: "key", type: "String" },
        { ...scalar, kind: "object", name: "user", type: "User", relationName: "LicenseKeyToUser", relationFromFields: ["userId"], relationToFields: ["id"] },
        { ...scalar, kind: "object", name: "activeDevices", type: "ActiveDevice", isList: true, relationName: "ActiveDeviceToLicenseKey", relationFromFields: [], relationToFields: [] },
      ],
    },
    {
      name: "ActiveDevice", dbName: null, primaryKey: null,
      fields: [
        { ...scalar, name: "id", type: "String", isId: true },
        { ...scalar, name: "licenseKeyId", type: "String" },
        { ...scalar, name: "deviceId", type: "String" },
        { ...scalar, name: "name", type: "String" },
        { ...scalar, name: "appVersion", type: "String" },
        { ...scalar, name: "osVersion", type: "String" },
        { ...scalar, name: "lastActiveAt", type: "DateTime" },
        { ...scalar, name: "createdAt", type: "DateTime" },
        { ...scalar, name: "updatedAt", type: "DateTime" },
        { ...scalar, kind: "object", name: "licenseKey", type: "LicenseKey", relationName: "ActiveDeviceToLicenseKey", relationFromFields: ["licenseKeyId"], relationToFields: ["id"] },
      ],
    },
  ],
  enums: [],
} as const;

const staffClaim = declareClaim("staff");
const schema = fromPrisma(datamodel as any, { notSecret: { LicenseKey: ["key"], ActiveDevice: ["licenseKeyId"] } } as any);
const permissions = definePermissions(schema as any, [
  defineModelRules(schema as any, "user", { read: (row: any, $: any) => $.or(row.id.is($.viewer.id), $.claim(staffClaim)) }),
  defineModelRules(schema as any, "licenseKey", { read: (row: any, $: any) => $.or(row.userId.is($.viewer.id), $.claim(staffClaim)) }),
  defineModelRules(schema as any, "activeDevice", { read: (row: any, $: any) => $.canRead(row.licenseKey) }),
] as any);

const TABLES = `
  CREATE TABLE "User" (id text PRIMARY KEY, email text NOT NULL);
  CREATE TABLE "LicenseKey" (id text PRIMARY KEY, "userId" text NOT NULL REFERENCES "User" (id) ON DELETE CASCADE, key text NOT NULL);
  CREATE INDEX ON "LicenseKey" ("userId");
  CREATE TABLE "ActiveDevice" (
    id text PRIMARY KEY, "licenseKeyId" text NOT NULL REFERENCES "LicenseKey" (id) ON DELETE CASCADE, "deviceId" text NOT NULL,
    name text NOT NULL, "appVersion" text NOT NULL, "osVersion" text NOT NULL,
    "lastActiveAt" timestamp(3) NOT NULL, "createdAt" timestamp(3) NOT NULL, "updatedAt" timestamp(3) NOT NULL,
    UNIQUE ("licenseKeyId", "deviceId"));`;

const SEED = `
  INSERT INTO "User" SELECT 'u' || i, 'user' || i || '@example.com' FROM generate_series(1, ${USERS}) i;
  INSERT INTO "LicenseKey" SELECT 'k' || i, 'u' || i, md5(i::text) FROM generate_series(1, ${USERS}) i;
  INSERT INTO "ActiveDevice" SELECT 'd' || i, 'k' || (1 + i % ${USERS}), 'device-' || i, 'MacBook Pro (' || i || ')', '3.0.0', 'macOS 15.1', now(), now(), now() FROM generate_series(1, ${DEVICES}) i;`;

const percentile = (values: number[], p: number) => {
  const sorted = [...values].sort((a, b) => a - b);
  return +sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))]!.toFixed(3);
};

/** CPU seconds of every postgres process (backends that exited are lost; the bench keeps its connections open). */
function postgresCpu(): number {
  let ticks = 0;
  for (const pid of readdirSync("/proc").filter((name) => /^\d+$/.test(name))) {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      const name = stat.slice(stat.indexOf("(") + 1, stat.lastIndexOf(")"));
      if (!name.startsWith("postgres")) continue;
      const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      ticks += Number(fields[11]) + Number(fields[12]);
    } catch {}
  }
  return ticks / 100;
}

const UPSERT = `INSERT INTO "ActiveDevice" (id, "licenseKeyId", "deviceId", name, "appVersion", "osVersion", "lastActiveAt", "createdAt", "updatedAt")
  VALUES ($1, $2, $3, 'MacBook Pro', $4, 'macOS 15.1', now(), now(), now())
  ON CONFLICT ("licenseKeyId", "deviceId") DO UPDATE SET "lastActiveAt" = now(), "appVersion" = EXCLUDED."appVersion", "updatedAt" = now()`;

let upserts = 0;
function upsertParams() {
  upserts++;
  // 90%: an existing device activates again (update path); 10%: a new device (insert path).
  if (Math.random() < 0.9) {
    const i = 1 + Math.floor(Math.random() * DEVICES);
    return [`n${upserts}`, `k${1 + (i % USERS)}`, `device-${i}`, `3.0.${upserts % 50}`];
  }
  return [`n${upserts}-${Math.random()}`, `k${1 + Math.floor(Math.random() * USERS)}`, `new-${upserts}-${Math.random()}`, "3.0.1"];
}

async function main() {
  const all: Record<string, Record<string, unknown>> = {};
  for (const mode of MODES) {
    const name = `clientdb_trig_${mode}_${Date.now()}`;
    const admin = new pg.Client({ connectionString: PG_URL });
    await admin.connect();
    await admin.query(`CREATE DATABASE ${name}`);
    const url = new URL(PG_URL);
    url.pathname = `/${name}`;
    const pool = new pg.Pool({ connectionString: url.toString(), max: CONCURRENCY + 8 });
    pool.on("error", () => {});
    const r: Record<string, unknown> = {};
    let engine: SyncEngine | null = null;
    try {
      await pool.query(TABLES);
      await pool.query(SEED);
      await pool.query(`VACUUM ANALYZE`);
      await pool.query(`CHECKPOINT`);
      r.tableBytes = Number((await pool.query(`SELECT sum(pg_total_relation_size(c.oid)) AS n FROM pg_class c WHERE c.relname IN ('User','LicenseKey','ActiveDevice') AND c.relkind = 'r'`)).rows[0].n);
      if (mode === "capture" || mode === "engine") {
        engine = createEngine({ permissions, database: pool });
        const t0 = performance.now();
        await engine.setup();
        r.setupMs = Math.round(performance.now() - t0);
        if (mode === "engine") await engine.start();
        await pool.query(`CHECKPOINT`);
      }
      const phase = async (label: string, ops: number, run: () => Promise<void>) => {
        if (mode === "capture") await pool.query(`DELETE FROM clientdb.changes`);
        const lsn0 = (await pool.query(`SELECT pg_current_wal_lsn() AS l`)).rows[0].l;
        const cpu0 = postgresCpu();
        const t0 = performance.now();
        await run();
        const writeMs = performance.now() - t0;
        if (mode === "engine") await engine!.idle();
        const drainedMs = performance.now() - t0;
        const lsn1 = (await pool.query(`SELECT pg_current_wal_lsn() AS l`)).rows[0].l;
        const wal = Number((await pool.query(`SELECT pg_wal_lsn_diff($1, $2) AS d`, [lsn1, lsn0])).rows[0].d);
        const cpu = postgresCpu() - cpu0;
        if (process.env.WALINSPECT && label === "concurrentUpsert") {
          await pool.query(`CREATE EXTENSION IF NOT EXISTS pg_walinspect`);
          const byRelation = await pool.query(
            `SELECT coalesce(c.relname, b.relfilenode::text) AS rel, sum(r.record_length) AS bytes, count(*) AS records
             FROM pg_get_wal_records_info($1, $2) r LEFT JOIN LATERAL (SELECT (regexp_match(r.block_ref, 'rel \\d+/\\d+/(\\d+)'))[1]::oid AS relfilenode) b ON TRUE
             LEFT JOIN pg_class c ON c.relfilenode = b.relfilenode GROUP BY 1 ORDER BY 2 DESC LIMIT 15`,
            [lsn0, lsn1],
          );
          r.walByRelation = byRelation.rows.map((row) => `${row.rel}: ${row.bytes}`);
        }
        r[label] = { writeMs: Math.round(writeMs), ...(mode === "engine" ? { untilDrainedMs: Math.round(drainedMs) } : {}), walBytesPerWrite: Math.round(wal / ops), pgCpuMsPerWrite: +((cpu * 1000) / ops).toFixed(3) };
      };

      // 1. One connection, one upsert after another (autocommit): the app activation path.
      const latencies: number[] = [];
      await phase("singleUpsert", SINGLE, async () => {
        const client = await pool.connect();
        for (let i = 0; i < SINGLE; i++) {
          const t0 = performance.now();
          await client.query(UPSERT, upsertParams());
          latencies.push(performance.now() - t0);
        }
        client.release();
      });
      Object.assign(r.singleUpsert as object, { p50Ms: percentile(latencies, 50), p99Ms: percentile(latencies, 99) });

      // 2. CONCURRENCY connections upserting as fast as they can for SECONDS.
      let done = 0;
      const concurrentLatencies: number[] = [];
      await phase("concurrentUpsert", 1, async () => {
        const end = performance.now() + SECONDS * 1000;
        await Promise.all(
          Array.from({ length: CONCURRENCY }, async () => {
            const client = await pool.connect();
            while (performance.now() < end) {
              const t0 = performance.now();
              await client.query(UPSERT, upsertParams());
              concurrentLatencies.push(performance.now() - t0);
              done++;
            }
            client.release();
          }),
        );
      });
      const concurrent = r.concurrentUpsert as Record<string, number>;
      concurrent.walBytesPerWrite = Math.round(concurrent.walBytesPerWrite! / done);
      concurrent.pgCpuMsPerWrite = +(concurrent.pgCpuMsPerWrite! / done).toFixed(3);
      Object.assign(concurrent, { writesPerSecond: Math.round(done / SECONDS), p50Ms: percentile(concurrentLatencies, 50), p99Ms: percentile(concurrentLatencies, 99) });

      // 3. One statement updating BULK rows (a backfill or a webhook batch).
      await phase("bulkUpdate", BULK, async () => {
        await pool.query(`UPDATE "ActiveDevice" SET "lastActiveAt" = now(), "updatedAt" = now() WHERE id IN (SELECT 'd' || i FROM generate_series(1, ${BULK}) i)`);
      });
      // 4. One statement inserting BULK rows.
      await phase("bulkInsert", BULK, async () => {
        await pool.query(`INSERT INTO "ActiveDevice" SELECT 'b' || i, 'k' || (1 + i % ${USERS}), 'bulk-' || i, 'Mac', '3.0.0', 'macOS', now(), now(), now() FROM generate_series(1, ${BULK}) i`);
      });

      if (mode !== "none") {
        await pool.query(`VACUUM ANALYZE`);
        r.clientdbBytes = Number((await pool.query(`SELECT coalesce(sum(pg_total_relation_size(c.oid)), 0) AS n FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'clientdb' AND c.relkind = 'r'`)).rows[0].n);
      }
      all[mode] = r;
      console.log(mode, JSON.stringify(r));
    } finally {
      if (engine) await engine.close();
      await pool.end();
      await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
      await admin.end();
    }
  }
  console.log(JSON.stringify(all, null, 2));
}

await main();
