import { createServer, request as httpRequest, type ClientRequest } from "node:http";
import type { AddressInfo } from "node:net";
import pg from "pg";
import { afterEach, expect, it } from "vitest";
import { clientHeaders } from "@clientdb/core";
import { issuesSchema } from "@clientdb/fixtures";
import { generateId } from "@clientdb/schema";
import { createFetchHandler, createSyncServer, type SyncEngine } from "@clientdb/server";
import { issuesPermissions } from "./issuesPermissions";
import { describePg, freshEngine } from "./pg";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** An engine on a pool of three connections, and a team whose first download is about 40 MB (20,000 issues). */
async function slowDownloadSetup() {
  const env = await freshEngine(issuesSchema, issuesPermissions);
  cleanups.push(env.close);
  const small = new pg.Pool({ connectionString: (env.pool as unknown as { options: { connectionString: string } }).options.connectionString, max: 3 });
  cleanups.push(() => small.end());
  const engine = env.another(issuesPermissions, { database: small }) as SyncEngine<typeof issuesSchema>;
  const ids = { alice: generateId(), team: generateId(), member: generateId() };
  await engine.systemWrite([
    { type: "create", model: "user", id: ids.alice, data: { id: ids.alice, name: "Alice" } },
    { type: "create", model: "team", id: ids.team, data: { id: ids.team, name: "Core" } },
    { type: "create", model: "teamMember", id: ids.member, data: { id: ids.member, userId: ids.alice, teamId: ids.team, role: "admin" } },
  ]);
  await env.pool.query(
    `INSERT INTO m_issue (tenant_id, id, "teamId", title, hidden, "assigneeId", "updatedAt", "archivedAt", "archivedBy")
     SELECT 'default', gen_random_uuid()::text, $1, repeat('x', 2000), false, NULL, 0, NULL, NULL FROM generate_series(1, 20000)`,
    [ids.team],
  );
  await engine.sequenceNow();
  const database = (env.pool as unknown as { options: { connectionString: string } }).options.connectionString.split("/").pop()!;
  // A page's own transaction is idle in transaction for an instant between its statements; a held one stays so.
  const heldTransactions = async () =>
    Number(
      (
        await env.pool.query(
          `SELECT count(*) FROM pg_stat_activity WHERE datname = $1 AND state = 'idle in transaction' AND clock_timestamp() - state_change > interval '250 milliseconds'`,
          [database],
        )
      ).rows[0].count,
    );
  const push = (send: (request: Request) => Promise<Response>, base: string) =>
    send(
      new Request(`${base}/pull`, {
        method: "POST",
        headers: { "content-type": "application/json", ...clientHeaders({ schema: engine.schema.id, clientId: "other" }) },
        body: JSON.stringify({ sinceSyncId: "0", knownTokens: [], transactions: [{ clientId: "other", clientTransactionId: generateId(), operations: [{ type: "update", model: "team", id: ids.team, data: { name: `Core ${Date.now()}` } }] }] }),
      }),
    ).then(async (response) => {
      const text = await response.text();
      if (!response.ok) throw new Error(text);
      return text;
    });
  return { engine, ids, heldTransactions, push };
}

/** Rejects when `work` takes longer than `ms`. */
const within = <T>(ms: number, work: Promise<T>) => Promise.race([work, new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`took over ${ms} ms`)), ms))]);

describePg("downloads a device reads slowly or abandons", () => {
  it("hold no connection while they wait: other requests on a pool of three still answer (Node server)", async () => {
    const { engine, ids, heldTransactions, push } = await slowDownloadSetup();
    const warnings: string[] = [];
    const onWarning = (warning: Error) => warnings.push(warning.name);
    process.on("warning", onWarning);
    cleanups.push(() => void process.off("warning", onWarning));
    const sync = createSyncServer(engine, { session: () => ({ viewer: ids.alice }), start: false });
    const server = createServer();
    sync.attach(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
    cleanups.push(() => sync.close());
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/sync`;
    // Three devices start their first download, read the first bytes, then stop reading.
    const stalled: ClientRequest[] = [];
    for (let index = 0; index < 3; index++) {
      const request = httpRequest(`${base}/bootstrap`);
      request.on("response", (response) => response.once("data", () => response.pause()));
      request.on("error", () => {});
      request.end();
      stalled.push(request);
    }
    cleanups.push(() => stalled.forEach((request) => request.destroy()));
    await new Promise((resolve) => setTimeout(resolve, 1500));
    expect(await heldTransactions()).toBe(0);
    await within(5000, push((request) => fetch(request), base));
    await within(5000, fetch(`${base}/pull`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ protocol: 3, clientId: "puller", since: "0" }) }).then((response) => response.text()));
    expect(warnings).not.toContain("MaxListenersExceededWarning");
  });

  it("hold no connection through the fetch handler either, and end once the device took nothing for the idle timeout", async () => {
    const { engine, ids, heldTransactions, push } = await slowDownloadSetup();
    const handler = createFetchHandler(engine, { session: () => ({ viewer: ids.alice }), downloadIdleTimeoutMs: 1000 });
    const base = "http://app.test/api/sync";
    const readers: ReadableStreamDefaultReader<Uint8Array>[] = [];
    for (let index = 0; index < 3; index++) {
      const reader = (await handler(new Request(`${base}/bootstrap`))).body!.getReader();
      await reader.read();
      readers.push(reader);
    }
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(await heldTransactions()).toBe(0);
    await within(5000, push(handler, base));
    // The devices never read again: after the idle timeout their downloads end.
    await new Promise((resolve) => setTimeout(resolve, 1500));
    for (const reader of readers) {
      let ended = false;
      for (let chunk = 0; chunk < 50 && !ended; chunk++) ended = await reader.read().then((result) => result.done, () => true);
      expect(ended).toBe(true);
    }
  });
});
