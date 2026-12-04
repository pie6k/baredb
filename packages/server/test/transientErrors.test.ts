import { afterEach, expect, it } from "vitest";
import { clientHeaders } from "@clientdb/core";
import { NextRequest } from "next/server";
import type { SyncPacket, WireTransaction } from "@clientdb/core";
import { Unavailable, clientdbHandler, createSession } from "@clientdb/server";
import { framecastPermissions, framecastSchema, seedFramecast } from "./framecast";
import { describePg, freshEngine } from "./pg";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function framecast() {
  const env = await freshEngine(framecastSchema, framecastPermissions);
  cleanups.push(env.close);
  const ids = await seedFramecast(env.engine);
  await env.engine.sequenceNow();
  // The next write to a device row loses its database connection, as a failover or a restart would.
  await env.pool.query(`
    CREATE SEQUENCE drop_once;
    CREATE FUNCTION drop_connection_once() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF nextval('drop_once') = 1 THEN PERFORM pg_terminate_backend(pg_backend_pid()); END IF;
      RETURN NEW;
    END $$;
    CREATE TRIGGER drop_connection_once BEFORE UPDATE ON "m_device" FOR EACH ROW EXECUTE FUNCTION drop_connection_once();
  `);
  return { ...env, ids };
}

const rename = (id: string, name: string, clientTransactionId: string): WireTransaction => ({
  clientId: "olga",
  clientTransactionId,
  operations: [{ type: "update", model: "device", id, data: { name } }],
});

const nameOf = async (env: Awaited<ReturnType<typeof framecast>>) => (await env.pool.query(`SELECT name FROM "m_device" WHERE id = $1`, [env.ids.olgaLaptop])).rows[0].name;

describePg("a write whose database connection fails", () => {
  it("is not refused: the engine throws Unavailable, and the resent transaction applies", async () => {
    const env = await framecast();
    const session = createSession(env.ids.olga);
    await expect(env.engine.mutate({ session, clientId: "olga" }, rename(env.ids.olgaLaptop, "Laptop A", "tx-1"))).rejects.toBeInstanceOf(Unavailable);
    expect(await env.engine.mutate({ session, clientId: "olga" }, rename(env.ids.olgaLaptop, "Laptop A", "tx-1"))).toEqual({ ok: true });
    expect(await nameOf(env)).toBe("Laptop A");
  });

  it("answers a pull carrying the transaction with 503, so the client keeps the transaction and retries", async () => {
    const env = await framecast();
    const handler = clientdbHandler(env.engine, { session: () => ({ viewer: env.ids.olga }) });
    const push = () =>
      handler.POST(
        new NextRequest("http://localhost/api/sync/pull", {
          method: "POST",
          headers: { "content-type": "application/json", ...clientHeaders({ schema: env.engine.schema.id, clientId: "olga" }) },
          body: JSON.stringify({ sinceSyncId: "0", knownTokens: [], transactions: [rename(env.ids.olgaLaptop, "Laptop B", "tx-2")] }),
        }),
      );
    const failed = await push();
    expect(failed.status).toBe(503);
    expect(await failed.json()).toMatchObject({ type: "error", code: "Unavailable" });
    const retried = await push();
    expect(retried.status).toBe(200);
    expect(JSON.parse((await retried.text()).trim().split("\n").at(-1)!)).toMatchObject({ type: "end", confirmed: ["tx-2"], rejected: [] });
    expect(await nameOf(env)).toBe("Laptop B");
  });

  it("drops a live connection without sending a rejection; the resend after reconnecting applies", async () => {
    const env = await framecast();
    const packets: SyncPacket[] = [];
    const dropped: unknown[] = [];
    const connection = await env.engine.connect({ session: createSession(env.ids.olga), clientId: "olga", send: (packet) => packets.push(packet), abort: (error) => dropped.push(error) });
    cleanups.push(() => connection.close());
    await connection.mutate([rename(env.ids.olgaLaptop, "Laptop C", "tx-3")]);
    expect(dropped).toHaveLength(1);
    expect(connection.closed).toBe(true);
    expect(packets.flatMap((packet) => packet.rejected ?? [])).toEqual([]);

    const again = await env.engine.connect({ session: createSession(env.ids.olga), clientId: "olga", send: () => {} });
    cleanups.push(() => again.close());
    await again.mutate([rename(env.ids.olgaLaptop, "Laptop C", "tx-3")]);
    expect(await nameOf(env)).toBe("Laptop C");
  });
});
