import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { NextRequest } from "next/server";
import { afterEach, expect, it } from "vitest";
import { createDatabaseClient, type TransactionRejection } from "@clientdb/client";
import { clientdbHandler, createSession, createSyncServer, requestToken, type RetentionOptions, type SyncEngine } from "@clientdb/server";
import { framecastPermissions, framecastSchema, seedFramecast } from "./framecast";
import { describePg, freshEngine } from "./pg";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function until(condition: () => boolean, timeoutMs = 5000) {
  const start = Date.now();
  while (!condition()) {
    if (Date.now() - start > timeoutMs) throw new Error("timed out waiting for condition");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

/** Everything the server keeps for a while (log entries, transaction ids) is three hours old. */
async function threeHoursPass(engine: SyncEngine) {
  await engine.pool.query(`UPDATE clientdb.log SET created_at = now() - interval '3 hours'`);
  await engine.pool.query(`UPDATE clientdb.transactions SET created_at = now() - interval '3 hours'`);
}

const roleOf = async (engine: SyncEngine, membership: string) => {
  return (await engine.pool.query(`SELECT role FROM "m_teamMember" WHERE id = $1`, [membership])).rows[0].role as string;
};

/** Olga's laptop on Framecast's HTTP sync endpoint; `network` decides what happens to each request. */
async function olgasLaptop(retention: RetentionOptions) {
  const env = await freshEngine(framecastSchema, framecastPermissions);
  cleanups.push(env.close);
  await env.engine.stop();
  const engine = env.another(framecastPermissions, { retention });
  const ids = await seedFramecast(engine);
  await engine.sequenceNow();
  const route = clientdbHandler(engine, { session: (request) => ({ viewer: request.headers.get("authorization")!.replace("Bearer ", "") }) });
  const network = { mode: "online" as "online" | "offline" | "answers lost", pulls: [] as string[][] };
  const fetchVia: typeof fetch = async (input, init) => {
    if (network.mode === "offline") throw new TypeError("fetch failed");
    const request = new NextRequest(input instanceof URL ? input : String(input), init as ConstructorParameters<typeof NextRequest>[1]);
    const response = await (request.method === "GET" ? route.GET(request) : route.POST(request));
    const body = await response.clone().text();
    if (request.nextUrl.pathname.endsWith("/pull")) network.pulls.push(body.trim().split("\n").map((line) => JSON.parse(line).type));
    if (network.mode === "answers lost") throw new TypeError("network connection was lost");
    return response;
  };
  const laptop = createDatabaseClient({ schema: framecastSchema, url: "http://framecast.test/api/sync", token: () => ids.olga, fetch: fetchVia, focusTarget: new EventTarget() });
  cleanups.push(() => laptop.$close());
  const rejections: TransactionRejection[] = [];
  laptop.$onTransactionError((rejection) => rejections.push(rejection));
  await laptop.$ready();
  return { engine, ids, laptop, network, rejections };
}

const deviceName = async (engine: SyncEngine, device: string) => {
  return (await engine.pool.query(`SELECT name FROM m_device WHERE id = $1`, [device])).rows[0].name as string;
};

/**
 * On the train Olga makes Max an admin: the server applies it, its answer never arrives. At her desk she makes Max a
 * member again. Still offline, the laptop renames itself (it tries to send that, and fails). Three hours pass.
 */
async function aLongTrainRide(retention: RetentionOptions) {
  const app = await olgasLaptop(retention);
  const { engine, ids, laptop, network } = app;
  network.mode = "answers lost";
  const promotion = laptop.teamMember.get(ids.maxInStudio)!.update({ role: "admin" });
  await until(() => laptop.$status === "offline");
  expect(await roleOf(engine, ids.maxInStudio)).toBe("admin");
  network.mode = "offline";
  await engine.systemWrite([{ type: "update", model: "teamMember", id: ids.maxInStudio, data: { role: "member" } }]);
  const rename = laptop.device.get(ids.olgaLaptop)!.update({ name: "Olga's old laptop" });
  await laptop.$sync().catch(() => {});
  await engine.sequenceNow();
  await threeHoursPass(engine);
  const pruned = await engine.prune();
  network.mode = "online";
  network.pulls.length = 0;
  return { ...app, promotion, rename, pruned };
}

describePg("resending after the server pruned what it kept", () => {
  it("a write applied but never confirmed is refused as Stale once the server no longer keeps its id, never applied twice", async () => {
    const { engine, ids, laptop, network, rejections, promotion, rename, pruned } = await aLongTrainRide({ log: "1h", transactions: "2h" });
    expect(pruned.logEntries).toBeGreaterThan(0);
    expect(pruned.transactions).toBeGreaterThan(0);

    await laptop.$sync();
    await until(() => laptop.$pendingCount === 0);
    // The server refuses to catch up a client behind its log before it applies anything; the client revalidates what it holds.
    expect(network.pulls[0]).toEqual(["revalidate"]);
    expect(await roleOf(engine, ids.maxInStudio)).toBe("member");
    expect(laptop.teamMember.get(ids.maxInStudio)!.role).toBe("member");
    // The rename was tried from the same old position: the server can't tell it from the promotion, so it refuses both.
    expect(rejections.map((rejection) => [rejection.clientTransactionId, rejection.code])).toEqual([
      [promotion.id, "Stale"],
      [rename.id, "Stale"],
    ]);
    await expect(promotion.confirmed).rejects.toMatchObject({ rejection: { code: "Stale" } });
    expect(await deviceName(engine, ids.olgaLaptop)).toBe("Olga's laptop");
    expect(laptop.device.get(ids.olgaLaptop)!.name).toBe("Olga's laptop");
  });

  it("while the server keeps the ids, a client behind the pruned log revalidates and each of its writes applies once", async () => {
    const { engine, ids, laptop, network, rejections, promotion, rename, pruned } = await aLongTrainRide({ log: "1h" });
    expect(pruned.logEntries).toBeGreaterThan(0);
    expect(pruned.transactions).toBe(0);

    await laptop.$sync();
    await until(() => laptop.$pendingCount === 0);
    expect(network.pulls[0]).toEqual(["revalidate"]);
    await promotion.confirmed;
    await rename.confirmed;
    expect(rejections).toEqual([]);
    // The promotion was applied once, on the train; Max stays the member Olga made him at her desk.
    expect(await roleOf(engine, ids.maxInStudio)).toBe("member");
    expect(laptop.teamMember.get(ids.maxInStudio)!.role).toBe("member");
    expect(await deviceName(engine, ids.olgaLaptop)).toBe("Olga's old laptop");
  });

  it("a write first sent after the client loaded afresh is not Stale", async () => {
    const { engine, ids, laptop, rejections } = await aLongTrainRide({ log: "1h", transactions: "2h" });
    await laptop.$sync();
    await until(() => laptop.$pendingCount === 0);
    const renamed = laptop.device.get(ids.olgaLaptop)!.update({ name: "Olga's laptop (2026)" });
    await renamed.confirmed;
    expect(rejections.map((rejection) => rejection.clientTransactionId)).not.toContain(renamed.id);
    expect(await deviceName(engine, ids.olgaLaptop)).toBe("Olga's laptop (2026)");
  });

  it("a write first sent on a socket the server resets counts as never sent: it applies after the fresh load", async () => {
    const env = await freshEngine(framecastSchema, framecastPermissions, { retention: { log: "1h", transactions: "2h" } });
    cleanups.push(env.close);
    const { engine } = env;
    const ids = await seedFramecast(engine);
    const sync = createSyncServer(engine, {
      session: (request) => {
        const token = requestToken(request);
        return token ? { viewer: token } : null;
      },
    });
    const server: Server = createServer();
    sync.attach(server);
    await new Promise<void>((resolve) => server.listen(0, resolve));
    cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
    cleanups.push(() => sync.close());
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/sync`;
    const laptop = createDatabaseClient({ schema: framecastSchema, url, live: true, token: () => ids.olga, reconnect: { minDelayMs: 20, maxDelayMs: 100 } });
    cleanups.push(() => laptop.$close());
    const rejections: TransactionRejection[] = [];
    laptop.$onTransactionError((rejection) => rejections.push(rejection));
    await laptop.$ready();

    // Something applied and pruned long ago moves the horizon past the laptop's position.
    laptop.$goOffline();
    await until(() => laptop.$status === "offline");
    const rename = laptop.device.get(ids.olgaLaptop)!.update({ name: "Olga's old laptop" });
    await engine.systemWrite([{ type: "update", model: "teamMember", id: ids.maxInStudio, data: { role: "admin" } }]);
    await engine.mutate({ session: createSession(ids.max), clientId: "max-phone" }, { clientId: "max-phone", clientTransactionId: "max-1", operations: [], baseSyncId: "0" });
    await engine.idle();
    await threeHoursPass(engine);
    expect((await engine.prune()).transactions).toBe(1);

    laptop.$reconnectNow();
    await rename.confirmed;
    expect(rejections).toEqual([]);
    expect(await deviceName(engine, ids.olgaLaptop)).toBe("Olga's old laptop");
  });
});
