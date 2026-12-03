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

    const stored = await env.pool.query(`SELECT tokens FROM clientdb.viewer_tokens WHERE viewer_id = $1`, [ids.sam]);
    expect(stored.rows[0]?.tokens).toContain(`team.members|${ids.studio}`);
    expect(await env.engine.sessionTokens(createSession(ids.sam), env.pool)).toEqual(expect.arrayContaining(stored.rows[0].tokens));
    const log = await env.pool.query(`SELECT action FROM clientdb.log ORDER BY position`);
    const actions = log.rows.map((row) => row.action as { kind: string; model?: string; viewer?: string; content?: Record<string, unknown> });
    expect(actions.findLast((action) => action.kind === "row" && action.model === "teamMember")?.content?.userId).toBe(ids.sam);
    const recomputed = actions.slice(actions.findLastIndex((action) => action.kind === "row" && action.model === "teamMember"));
    const recomputedFor = recomputed.filter((action) => action.kind === "tokens").map((action) => action.viewer);
    expect(recomputedFor).toEqual(expect.arrayContaining([ids.max, ids.sam]));
    expect(recomputedFor).not.toContain(ids.ada);
  });
});
