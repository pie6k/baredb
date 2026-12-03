import { afterEach, expect, it } from "vitest";
import { createSession } from "@clientdb/server";
import { framecastPermissions, framecastSchema, seedFramecast } from "./framecast";
import { describePg, freshEngine } from "./pg";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

describePg("an update the database changes as it stores it", () => {
  it("routes, re-checks memberships and logs with the stored row, not the one the write asked for", async () => {
    const env = await freshEngine(framecastSchema, framecastPermissions);
    cleanups.push(env.close);
    const ids = await seedFramecast(env.engine);
    await env.engine.sequenceNow();
    // The app's own trigger moves a membership handed to Ada to Sam instead.
    await env.pool.query(
      `CREATE FUNCTION redirect_member() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW."userId" = $1 THEN NEW."userId" := $2; END IF; RETURN NEW; END $$`.replace("$1", `'${ids.ada}'`).replace("$2", `'${ids.sam}'`),
    );
    await env.pool.query(`CREATE TRIGGER redirect_member BEFORE UPDATE ON "m_teamMember" FOR EACH ROW EXECUTE FUNCTION redirect_member()`);

    await env.engine.systemWrite([{ type: "update", model: "teamMember", id: ids.maxInStudio, data: { userId: ids.ada } }]);
    await env.engine.sequenceNow();

    const stored = await env.pool.query(`SELECT groups FROM clientdb_viewer_groups WHERE viewer_id = $1`, [ids.sam]);
    expect(stored.rows[0]?.groups).toEqual(await env.engine.sessionGroups(createSession(ids.sam)));
    const log = await env.pool.query(`SELECT actions FROM clientdb_log ORDER BY sync_id DESC LIMIT 1`);
    const actions = log.rows[0].actions as { kind: string; model?: string; viewerId?: string; data?: Record<string, unknown> }[];
    expect(actions.find((action) => action.kind === "row" && action.model === "teamMember")?.data?.userId).toBe(ids.sam);
    expect(actions.filter((action) => action.kind === "groups").map((action) => action.viewerId).sort()).toEqual([ids.max, ids.sam].sort());
  });
});
