import { afterEach, expect, it } from "vitest";
import { createSchema, model, t } from "@clientdb/schema";
import { defineModelRules, definePermissions } from "@clientdb/server";
import { describePg, freshEngine } from "./pg";

const user = model({ name: t.string() }, { load: "eager" });
const note = model({ title: t.string() }, { load: "eager" });
const schema = createSchema({ user, note }, { viewer: "user" });
const permissions = definePermissions(schema, [
  defineModelRules(schema, "user", { read: (row, $) => row.id.is($.viewer.id) }),
  defineModelRules(schema, "note", { read: (_row, $) => $.authenticated }),
]);

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function stoppedEngine() {
  const env = await freshEngine(schema, permissions);
  cleanups.push(env.close);
  await env.engine.stop();
  const logged = async () => (await env.pool.query(`SELECT action FROM clientdb.log ORDER BY position`)).rows.map((row) => row.action as { kind: string; id?: string }).filter((action) => action.kind === "row").map((action) => action.id);
  return { ...env, logged };
}

describePg("sequenceNow", () => {
  it("drains from many instances at once (serverless) without failing a write, the log gap-free", async () => {
    const env = await freshEngine(schema, permissions);
    cleanups.push(env.close);
    await env.engine.stop();
    const instances = Array.from({ length: 8 }, () => env.another(permissions));
    let next = 0;
    await Promise.all(
      instances.map(async (instance) => {
        while (next < 400) {
          const index = next++;
          await instance.systemWrite([{ type: "create", model: "note", id: `n${index}`, data: { id: `n${index}`, title: "N" } }]);
          await instance.sequenceNow();
        }
      }),
    );
    const log = await env.pool.query(`SELECT position, action->>'kind' AS kind, action->>'id' AS id FROM clientdb.log ORDER BY position`);
    expect(log.rows.map((row) => Number(row.position))).toEqual(log.rows.map((_, index) => index + 1));
    expect(new Set(log.rows.filter((row) => row.kind === "row").map((row) => row.id)).size).toBe(400);
  });

  it("drains a change committed after another process's drain started, though that drain took a later id", async () => {
    const { engine, pool, logged } = await stoppedEngine();
    // Change ids are drawn at insert time: "a" draws the earlier id but commits after "b".
    const writer = await pool.connect();
    const holder = await pool.connect();
    try {
      await writer.query(`BEGIN; INSERT INTO m_note (tenant_id, id, title) VALUES ('default', 'a', 'A')`);
      await engine.systemWrite([{ type: "create", model: "note", id: "b", data: { id: "b", title: "B" } }]);
      // Another process's drain holds the lock, with a snapshot from before "a" committed: it takes "b" only.
      await holder.query(`BEGIN ISOLATION LEVEL REPEATABLE READ; SELECT pg_try_advisory_xact_lock(hashtext('clientdb_drain'))`);
      const taken = (await holder.query(`DELETE FROM clientdb.changes RETURNING id`)).rows.map((row) => Number(row.id));
      await writer.query("COMMIT");
      const waiting = engine.sequenceNow();
      await new Promise((resolve) => setTimeout(resolve, 100));
      await holder.query(`UPDATE clientdb.head SET drained = GREATEST(drained, $1) WHERE id = 1`, [Math.max(...taken)]);
      await holder.query("COMMIT");
      await waiting;
    } finally {
      writer.release();
      holder.release();
    }
    expect(await logged()).toEqual(["a"]);
  });

  it("runs once more for every call made while a run is in progress", async () => {
    const { engine, logged } = await stoppedEngine();
    const target = engine as unknown as { sequenceAll: () => Promise<void> };
    const original = target.sequenceAll.bind(engine);
    let runs = 0;
    target.sequenceAll = () => {
      runs++;
      return original();
    };
    await engine.systemWrite([{ type: "create", model: "note", id: "a", data: { id: "a", title: "A" } }]);
    await Promise.all(Array.from({ length: 10 }, () => engine.sequenceNow()));
    expect(runs).toBe(2);
    expect(await logged()).toEqual(["a"]);
  });

  it("sequences what was committed before the call, even while an earlier run is in progress", async () => {
    const { engine, logged } = await stoppedEngine();
    await engine.systemWrite([{ type: "create", model: "note", id: "a", data: { id: "a", title: "A" } }]);
    const first = engine.sequenceNow();
    await engine.systemWrite([{ type: "create", model: "note", id: "b", data: { id: "b", title: "B" } }]);
    await engine.sequenceNow();
    expect((await logged()).sort()).toEqual(["a", "b"]);
    await first;
  });

  it("keeps the background loop running when a pass fails", async () => {
    const env = await freshEngine(schema, permissions);
    cleanups.push(env.close);
    const engine = env.engine;
    const target = engine as unknown as { drainStep: (batchSize: number) => Promise<number> };
    const original = target.drainStep.bind(engine);
    let failures = 1;
    target.drainStep = (batchSize) => (failures-- > 0 ? Promise.reject(new Error("deadlock detected")) : original(batchSize));
    const warn = console.warn;
    const warnings: unknown[][] = [];
    console.warn = (...args: unknown[]) => warnings.push(args);
    try {
      await engine.systemWrite([{ type: "create", model: "note", id: "a", data: { id: "a", title: "A" } }]);
      const deadline = Date.now() + 5000;
      while ((await env.pool.query(`SELECT count(*)::int AS n FROM clientdb.log`)).rows[0].n === 0) {
        if (Date.now() > deadline) throw new Error("the write was never sequenced");
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    } finally {
      console.warn = warn;
    }
    expect(warnings).toContainEqual(["clientdb: background pass failed", "deadlock detected"]);
  });

  it("lets a failed run reject only its own callers", async () => {
    const { engine, logged } = await stoppedEngine();
    const target = engine as unknown as { sequenceAll: () => Promise<void> };
    const original = target.sequenceAll.bind(engine);
    let failures = 1;
    target.sequenceAll = () => (failures-- > 0 ? Promise.reject(new Error("Connection terminated unexpectedly")) : original());
    await engine.systemWrite([{ type: "create", model: "note", id: "a", data: { id: "a", title: "A" } }]);
    const first = engine.sequenceNow();
    const second = engine.sequenceNow();
    await expect(first).rejects.toThrow("Connection terminated");
    await second;
    expect(await logged()).toEqual(["a"]);
  });
});
