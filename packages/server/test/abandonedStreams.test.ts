import { afterEach, expect, it, vi } from "vitest";
import type { PoolClient } from "pg";
import { issuesSchema } from "@clientdb/fixtures";
import { generateId } from "@clientdb/schema";
import { createSession } from "@clientdb/server";
import { issuesPermissions } from "./issuesPermissions";
import { describePg, freshEngine } from "./pg";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

describePg("abandoned streams", () => {
  it("return their connection outside the read-only snapshot when the consumer stops reading", async () => {
    const env = await freshEngine(issuesSchema, issuesPermissions);
    cleanups.push(env.close);
    const { engine, pool } = env;
    const viewer = generateId();
    await engine.systemWrite([{ type: "create", model: "user", id: viewer, data: { id: viewer, name: "Ann" } }]);
    await engine.idle();
    const session = createSession(viewer);
    const streams = [() => engine.bootstrap(session, { sequenceInline: false }), () => engine.pull({ session, clientId: "ann", since: "0", knownTokens: [], sequenceInline: false })];
    for (const open of streams) {
      const connect = vi.spyOn(pool, "connect");
      const stream = open();
      expect((await stream.next()).value).toMatchObject({ type: "meta" });
      await stream.return(undefined);
      const client = (await connect.mock.results[0]!.value) as PoolClient;
      connect.mockRestore();
      expect((await client.query("SHOW transaction_read_only")).rows[0].transaction_read_only).toBe("off");
    }
  });
});
