import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createEngine, defineModelRules, definePermissions, type SyncEngine } from "@clientdb/server";
import { fromPrisma } from "@clientdb/prisma";
import { scalar } from "./invoices";

const PG_URL = process.env.CLIENTDB_TEST_PG;
const describePg = PG_URL ? describe : describe.skip;

/** Uploads whose progress and last-seen time stay on the server: busy columns the schema doesn't sync. */
const datamodel = {
  models: [
    { name: "User", dbName: null, primaryKey: null, fields: [{ ...scalar, name: "id", type: "String", isId: true }] },
    {
      name: "Upload",
      dbName: null,
      primaryKey: null,
      fields: [
        { ...scalar, name: "id", type: "String", isId: true },
        { ...scalar, name: "ownerId", type: "String" },
        { ...scalar, name: "name", type: "String" },
        { ...scalar, name: "progress", type: "Int" },
        { ...scalar, name: "lastSeenAt", type: "DateTime", isRequired: false },
      ],
    },
  ],
  enums: [],
} as const;

const schema = fromPrisma(datamodel, { omit: { Upload: ["progress", "lastSeenAt"] } });
const permissions = definePermissions(schema, [
  defineModelRules(schema, "user", { read: (user, $) => user.id.is($.viewer.id) }),
  defineModelRules(schema, "upload", { read: (upload, $) => upload.ownerId.is($.viewer.id) }),
]);

describePg("capture skips writes to columns the schema doesn't sync", () => {
  const name = `clientdb_uc_${Math.random().toString(36).slice(2, 10)}`;
  let pool: pg.Pool;
  let engine: SyncEngine<typeof schema>;
  const queued = async () => Number((await pool.query(`SELECT count(*) FROM clientdb.changes WHERE model = 'upload'`)).rows[0].count);
  const logged = async () => (await pool.query(`SELECT action FROM clientdb.log WHERE action->>'model' = 'upload' OR action->'models' ? 'upload' ORDER BY position`)).rows.map((row) => row.action);

  beforeAll(async () => {
    const admin = new pg.Client({ connectionString: PG_URL });
    await admin.connect();
    await admin.query(`CREATE DATABASE ${name}`);
    await admin.end();
    const url = new URL(PG_URL!);
    url.pathname = `/${name}`;
    pool = new pg.Pool({ connectionString: url.toString(), max: 4 });
    await pool.query(`
      CREATE TABLE "User" (id text PRIMARY KEY);
      CREATE TABLE "Upload" (id text PRIMARY KEY, "ownerId" text NOT NULL, name text NOT NULL, progress int NOT NULL DEFAULT 0, "lastSeenAt" timestamp(3));
    `);
    // Statements over 3 rows are logged as one invalidation.
    engine = createEngine({ permissions, database: pool, bulkRows: 3 });
    await engine.setup();
    await pool.query(`INSERT INTO "Upload" (id, "ownerId", name) SELECT 'u' || i, 'alice', 'file ' || i FROM generate_series(1, 6) i`);
    await engine.sequenceNow();
  }, 60_000);

  afterAll(async () => {
    await engine?.stop();
    await pool?.end();
    const admin = new pg.Client({ connectionString: PG_URL });
    await admin.connect();
    await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
    await admin.end();
  });

  it("queues nothing for an update of unsynced columns only, row by row or in bulk, and logs nothing", async () => {
    const before = (await logged()).length;
    await pool.query(`UPDATE "Upload" SET progress = progress + 10, "lastSeenAt" = now() WHERE id = 'u1'`);
    await pool.query(`UPDATE "Upload" SET progress = 50`);
    expect(await queued()).toBe(0);
    await engine.sequenceNow();
    expect((await logged()).length).toBe(before);
  });

  it("captures an update that also changes a synced column, or the key", async () => {
    const before = (await logged()).length;
    await pool.query(`UPDATE "Upload" SET progress = 99, name = 'renamed' WHERE id = 'u2'`);
    await pool.query(`UPDATE "Upload" SET id = 'u2b' WHERE id = 'u2'`);
    expect(await queued()).toBe(3);
    await engine.sequenceNow();
    const actions = (await logged()).slice(before);
    // The drain reads rows as they are now: u2 is gone, u2b holds the new name.
    expect(actions.map((action) => [action.kind, action.id])).toEqual([
      ["row", "u2"],
      ["row", "u2"],
      ["row", "u2b"],
    ]);
    expect(actions.at(-1).content.name).toBe("renamed");
    // Unsynced columns never reach the log.
    expect(JSON.stringify(actions)).not.toContain("progress");
  });

  it("logs one invalidation for a bulk update that changes a synced column", async () => {
    const before = (await logged()).length;
    await pool.query(`UPDATE "Upload" SET name = name || '!', progress = 0`);
    await engine.sequenceNow();
    expect((await logged()).slice(before).map((action) => action.kind)).toEqual(["invalidate"]);
  });
});
