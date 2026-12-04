import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, expect, it } from "vitest";
import { createDatabaseClient, NotAllowedError } from "@clientdb/client";
import { generateId } from "@clientdb/schema";
import { connectClient, createSession, createSyncServer, NotAllowedError as ServerNotAllowedError, RequestError, requestToken } from "@clientdb/server";
import { staffClaim, framecastPermissions, framecastSchema, seedFramecast } from "./framecast";
import { describePg, freshEngine } from "./pg";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** Framecast on engine-owned tables, with Olga's dashboard (everything she reads) and Sam's admin panel (lazy, staff). */
async function framecast() {
  const env = await freshEngine(framecastSchema, framecastPermissions);
  cleanups.push(env.close);
  const { engine, pool } = env;
  const ids = await seedFramecast(engine);
  await engine.idle();
  const olga = await connectClient(engine, { viewer: ids.olga, load: "all" });
  const ada = await connectClient(engine, { viewer: ids.ada, load: "all" });
  const sam = await connectClient(engine, { viewer: ids.sam, claims: [staffClaim(true)], load: "lazy", sessionLoad: "lazy", forceSync: true });
  cleanups.push(olga.disconnect, ada.disconnect, sam.disconnect);
  /** A backend write the capture triggers miss (`session_replication_role = replica`), so clientdb never hears of it. */
  const backendWrite = async (sql: string, params: unknown[]) => {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SET LOCAL session_replication_role = replica");
      await client.query(sql, params);
      await client.query("COMMIT");
    } finally {
      client.release();
    }
  };
  return { engine, ids, olga, ada, sam, backendWrite };
}

describePg("forceSync", () => {
  it("revalidates the caller's rows a backend changed behind clientdb's back; other clients repair on their next revalidation", async () => {
    const { engine, ids, olga, sam, backendWrite } = await framecast();
    await backendWrite(`UPDATE m_payment SET status = 'refunded' WHERE id = $1`, [ids.personalJanuary]);
    await engine.idle();
    expect(olga.db.payment.get(ids.personalJanuary)?.status).toBe("paid");

    const outcome = await sam.db.subscription.forceSync([ids.personal]);
    expect(outcome).toEqual({ missing: [] });
    expect(sam.db.subscription.get(ids.personal)?.plan).toBe("pro");
    expect(sam.db.payment.get(ids.personalJanuary)?.status).toBe("refunded");
    expect(sam.db.payment.where({ subscriptionId: ids.personal }).status).toBe("complete");
    await engine.idle();
    expect(olga.db.payment.get(ids.personalJanuary)?.status).toBe("paid");
    await olga.db.$view.revalidateAll();
    expect(olga.db.payment.get(ids.personalJanuary)?.status).toBe("refunded");
  });

  it("reads the caller's roots again: a subscription moved to another customer by SQL moves on every device that revalidates", async () => {
    const { engine, ids, olga, ada, sam, backendWrite } = await framecast();
    await backendWrite(`UPDATE m_subscription SET "customerId" = $1 WHERE id = $2`, [ids.ada, ids.personal]);
    const customer = sam.db.user.get(ids.ada);
    expect(customer).toBeUndefined();
    await sam.db.user.where({ email: "ada@lovelace.test" }).preload();

    const outcome = await sam.db.subscription.forceSync([ids.personal]);
    expect(outcome.missing).toEqual([]);
    expect(sam.db.subscription.get(ids.personal)?.customerId).toBe(ids.ada);
    await engine.idle();
    expect(olga.db.subscription.get(ids.personal)).toBeDefined();
    await Promise.all([olga.db.$view.revalidateAll(), ada.db.$view.revalidateAll()]);
    expect(olga.db.subscription.get(ids.personal)).toBeUndefined();
    expect(olga.db.payment.get(ids.personalJanuary)).toBeUndefined();
    expect(ada.db.subscription.get(ids.personal)?.customerId).toBe(ids.ada);
    expect(ada.db.payment.where({ subscriptionId: ids.personal }).count).toBe(2);
    expect(sam.db.user.get(ids.ada)?.subscriptions.count).toBe(2);
  });

  it("drops rows deleted by SQL from the caller's device, and reports them missing", async () => {
    const { ids, sam, backendWrite } = await framecast();
    await sam.db.payment.where({ subscriptionId: ids.personal }).preload();
    expect(sam.db.payment.get(ids.personalJanuary)).toBeDefined();
    await backendWrite(`DELETE FROM m_payment WHERE id = $1`, [ids.personalJanuary]);
    const outcome = await sam.db.payment.forceSync([ids.personalJanuary, ids.personalFebruary]);
    expect(outcome.missing).toEqual([ids.personalJanuary]);
    expect(sam.db.payment.get(ids.personalJanuary)).toBeUndefined();
    expect(sam.db.payment.get(ids.personalFebruary)).toBeDefined();
  });

  it("answers a hidden row exactly like a missing one", async () => {
    const { engine, ids } = await framecast();
    const ada = createSession(ids.ada, { forceSync: true });
    const missing = generateId();
    const hidden = await engine.forceSync(ada, { model: "subscription", ids: [ids.personal] });
    const absent = await engine.forceSync(ada, { model: "subscription", ids: [missing] });
    const shape = (result: typeof hidden, id: string) => JSON.stringify(result).replaceAll(id, "<id>");
    expect(shape(hidden, ids.personal)).toBe(shape(absent, missing));
    expect(hidden).toMatchObject({ actions: [], covered: [{ model: "subscription", field: "id", key: ids.personal }], missing: [ids.personal] });
  });

  it("needs forceSync on the session, and takes at most 100 ids of one synced model", async () => {
    const { engine, ids } = await framecast();
    await expect(engine.forceSync(createSession(ids.sam, { claims: [staffClaim(true)] }), { model: "subscription", ids: [ids.personal] })).rejects.toThrow(ServerNotAllowedError);
    const staff = createSession(ids.sam, { claims: [staffClaim(true)], forceSync: true });
    const tooMany = Array.from({ length: 101 }, () => generateId());
    await expect(engine.forceSync(staff, { model: "payment", ids: tooMany })).rejects.toThrow(/at most 100 ids/);
    await expect(engine.forceSync(staff, { model: "nope", ids: [ids.personal] })).rejects.toThrow(RequestError);
    await expect(engine.forceSync(staff, { model: "payment", ids: [] })).rejects.toMatchObject({ code: "BadRequest" });
    // Calls of one viewer run one after another.
    const results = await Promise.all([engine.forceSync(staff, { model: "subscription", ids: [ids.personal] }), engine.forceSync(staff, { model: "subscription", ids: [ids.adaPlan] })]);
    expect(results.map((result) => result.missing)).toEqual([[], []]);
  });

  it("works over HTTP from an entity of a read-only staff client", async () => {
    const { engine, ids, olga, backendWrite } = await framecast();
    const sync = createSyncServer(engine, {
      session: (request) => {
        const token = requestToken(request) ?? "";
        const isStaff = token === ids.sam;
        return { viewer: token, claims: [staffClaim(isStaff)], load: isStaff ? "lazy" : "all", forceSync: isStaff, readOnly: isStaff };
      },
    });
    const server: Server = createServer();
    sync.attach(server);
    await new Promise<void>((resolve) => server.listen(0, resolve));
    cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
    cleanups.push(() => sync.close());
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/sync`;
    const adminDb = createDatabaseClient({ schema: framecastSchema, url, token: () => ids.sam, load: "lazy", readOnly: true });
    const dashboardDb = createDatabaseClient({ schema: framecastSchema, url, token: () => ids.olga, load: "all" });
    cleanups.push(() => adminDb.$close(), () => dashboardDb.$close());

    await adminDb.subscription.where({ customerId: ids.olga }).preload();
    const personal = adminDb.subscription.get(ids.personal)!;
    await backendWrite(`UPDATE m_subscription SET seats = 5 WHERE id = $1`, [ids.personal]);
    await personal.forceSync();
    expect(personal.seats).toBe(5);
    await olga.db.$view.revalidateAll();
    expect(olga.db.subscription.get(ids.personal)?.seats).toBe(5);

    await dashboardDb.$ready();
    await expect(dashboardDb.subscription.get(ids.personal)!.forceSync()).rejects.toBeInstanceOf(NotAllowedError);
  });
});
