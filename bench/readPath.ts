import { performance } from "node:perf_hooks";
import pg from "pg";
import { declareClaim } from "@clientdb/schema";
import { createEngine, createSession, defineModelRules, definePermissions } from "@clientdb/server";
import { fromPrisma } from "@clientdb/prisma";

/**
 * The read path end to end, in process (`yarn bench:reads`): a customer's lazy load of one licence key's devices, a
 * customer's `load: "all"` bootstrap and a staff load by id, on a Screen Studio-shaped database (100k users and licence
 * keys, 300k devices). Each answer includes the parents its rows need. Requires CLIENTDB_TEST_PG.
 */
const PG_URL = process.env.CLIENTDB_TEST_PG!;
const USERS = Number(process.env.USERS ?? 100_000);
const DEVICES = Number(process.env.DEVICES ?? 300_000);
const RUNS = Number(process.env.RUNS ?? 2_000);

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

const percentile = (values: number[], p: number) => +[...values].sort((a, b) => a - b)[Math.min(values.length - 1, Math.floor(values.length * p))]!.toFixed(3);

async function main() {
  const name = `clientdb_reads_${Date.now()}`;
  const admin = new pg.Client({ connectionString: PG_URL });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${name}`);
  const url = new URL(PG_URL);
  url.pathname = `/${name}`;
  const pool = new pg.Pool({ connectionString: url.toString(), max: 8 });
  pool.on("error", () => {});
  const engine = createEngine({ permissions, database: pool });
  try {
    await pool.query(`
      CREATE TABLE "User" (id text PRIMARY KEY, email text NOT NULL);
      CREATE TABLE "LicenseKey" (id text PRIMARY KEY, "userId" text NOT NULL REFERENCES "User" (id), key text NOT NULL);
      CREATE INDEX ON "LicenseKey" ("userId");
      CREATE TABLE "ActiveDevice" (
        id text PRIMARY KEY, "licenseKeyId" text NOT NULL REFERENCES "LicenseKey" (id), "deviceId" text NOT NULL,
        name text NOT NULL, "appVersion" text NOT NULL, "osVersion" text NOT NULL,
        "lastActiveAt" timestamp(3) NOT NULL, "createdAt" timestamp(3) NOT NULL, "updatedAt" timestamp(3) NOT NULL,
        UNIQUE ("licenseKeyId", "deviceId"));
      INSERT INTO "User" SELECT 'u' || i, 'user' || i || '@example.com' FROM generate_series(1, ${USERS}) i;
      INSERT INTO "LicenseKey" SELECT 'k' || i, 'u' || i, md5(i::text) FROM generate_series(1, ${USERS}) i;
      INSERT INTO "ActiveDevice" SELECT 'd' || i, 'k' || (1 + i % ${USERS}), 'device-' || i, 'Mac ' || i, '3.0.0', 'macOS 15.1', now(), now(), now() FROM generate_series(1, ${DEVICES}) i;`);
    const t0 = performance.now();
    await engine.setup();
    const setupMs = Math.round(performance.now() - t0);
    await pool.query(`VACUUM ANALYZE`);
    const customer = (user: number) => createSession(`u${user}`, { load: "all" });
    const staff = createSession("u1", { claims: [staffClaim(true)], load: "lazy" });
    const random = () => 1 + Math.floor(Math.random() * USERS);

    const cases: Record<string, () => Promise<number>> = {
      "customer: devices of one licence key (lazy load)": async () => {
        const user = random();
        const result = await engine.partialMany(customer(user), [{ model: "activeDevice", field: "licenseKeyId", key: `k${user}` }], { sequenceInline: false });
        return result.actions.length;
      },
      'customer: load: "all" bootstrap': async () => {
        let rows = 0;
        for await (const message of engine.bootstrap(customer(random()), { load: "all", sequenceInline: false })) if (message.type === "rows") rows += message.rows.length;
        return rows;
      },
      "staff: one licence key by id (lazy load)": async () => {
        const result = await engine.partialMany(staff, [{ model: "licenseKey", field: "id", key: `k${random()}` }], { sequenceInline: false });
        return result.actions.length;
      },
    };
    const results: Record<string, unknown> = { users: USERS, devices: DEVICES, setupMs };
    for (const [label, run] of Object.entries(cases)) {
      for (let i = 0; i < 200; i++) await run();
      const times: number[] = [];
      let rows = 0;
      for (let i = 0; i < RUNS; i++) {
        const start = performance.now();
        rows += await run();
        times.push(performance.now() - start);
      }
      results[label] = { p50Ms: percentile(times, 0.5), p99Ms: percentile(times, 0.99), rowsPerAnswer: +(rows / RUNS).toFixed(2) };
    }
    console.log(JSON.stringify(results, null, 2));
  } finally {
    await engine.close();
    await pool.end();
    await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
    await admin.end();
  }
}

await main();
