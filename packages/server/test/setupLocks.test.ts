import { afterEach, expect, it } from "vitest";
import { generateId } from "@clientdb/schema";
import { framecastPermissions, framecastSchema, seedFramecast } from "./framecast";
import { describePg, freshEngine } from "./pg";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function waitUntil(check: () => Promise<boolean>) {
  for (let i = 0; i < 200; i++) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("timed out");
}

describePg("setup while the app writes", () => {
  it("doesn't deadlock with a write that holds a synced table and then fires its capture trigger", async () => {
    const env = await freshEngine(framecastSchema, framecastPermissions);
    cleanups.push(env.close);
    const ids = await seedFramecast(env.engine);
    await env.engine.sequenceNow();
    // An outdated trigger: setup has to replace the capture triggers of m_license.
    await env.pool.query(`DROP TRIGGER clientdb_capture_truncate ON "m_license"`);

    const writer = await env.pool.connect();
    cleanups.push(() => writer.release());
    await writer.query("BEGIN");
    await writer.query(`LOCK TABLE "m_license" IN ROW EXCLUSIVE MODE`);
    const setup = env.engine.setup();
    const waitingForLicense = async () =>
      (await env.pool.query(`SELECT 1 FROM pg_locks WHERE relation = '"m_license"'::regclass AND NOT granted`)).rowCount! > 0;
    await waitUntil(waitingForLicense);
    // The insert's trigger reads clientdb.head and writes clientdb.changes.
    const id = generateId();
    await writer.query(`INSERT INTO "m_license" (tenant_id, id, "subscriptionId", "assigneeId", key) VALUES ('default', $1, $2, $3, 'K')`, [id, ids.studioPlan, ids.max]);
    await writer.query("COMMIT");
    await setup;

    const triggers = await env.pool.query(`SELECT count(*)::int AS n FROM pg_trigger WHERE tgrelid = '"m_license"'::regclass AND tgname LIKE 'clientdb\\_capture\\_%'`);
    expect(triggers.rows[0].n).toBe(4);
    await env.engine.sequenceNow();
    const logged = await env.pool.query(`SELECT 1 FROM clientdb.log WHERE action->>'model' = 'license' AND action->>'id' = $1`, [id]);
    expect(logged.rowCount).toBe(1);
  });

  it("waits for no write when nothing changed", async () => {
    const env = await freshEngine(framecastSchema, framecastPermissions);
    cleanups.push(env.close);
    await seedFramecast(env.engine);
    const writer = await env.pool.connect();
    cleanups.push(() => writer.release());
    await writer.query("BEGIN");
    // What a write in progress holds: its table, the queue its trigger wrote, the head it read.
    await writer.query(`LOCK TABLE "m_license", clientdb.changes IN ROW EXCLUSIVE MODE`);
    await writer.query(`LOCK TABLE clientdb.head IN ACCESS SHARE MODE`);
    await writer.query(`SET LOCAL lock_timeout = '1s'`);
    const statements = await env.engine.setup();
    await writer.query("ROLLBACK");
    expect(statements.filter((statement) => !statement.startsWith("INSERT INTO clientdb."))).toEqual([]);
  });
});
