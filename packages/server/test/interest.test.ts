import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { WebSocket as NodeWebSocket } from "ws";
import { afterEach, describe, expect, it } from "vitest";
import { createDatabaseClient } from "@clientdb/client";
import { InterestMatcher, buildInterestFilter, type LoadResult, type SyncAction, type SyncPacket } from "@clientdb/core";
import { generateId } from "@clientdb/schema";
import { connectClient, createFetchHandler, createSyncServer, requestToken, type SyncEngine } from "@clientdb/server";
import { $staff, framecastPermissions, framecastSchema, seedFramecast } from "./framecast";
import { describePg, freshEngine } from "./pg";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const until = async (predicate: () => boolean, timeoutMs = 5000) => {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error("timed out waiting for condition");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
};

const seats = (engine: SyncEngine, subscriptionId: string, value: number) => engine.systemWrite([{ type: "update", model: "subscription", id: subscriptionId, data: { seats: value } }]);

describe("interest filters", () => {
  const matcher = (keys: string[], models = ["subscription"]) => new InterestMatcher(framecastSchema, { models, filter: buildInterestFilter(keys) });
  const upsert = (id: string, customerId: string, teamId: string | null = null): SyncAction => ({ type: "upsert", model: "subscription", id, revision: 1, row: [id, customerId, teamId, "pro", 1] });

  it("keeps rows held by id, rows of complete loads by any load key, whole models, and every model it doesn't list", () => {
    const interest = matcher(["subscription\u0000id\u0000s1", "subscription\u0000customerId\u0000u1"]);
    expect(interest.matches(upsert("s1", "u9"))).toBe(true);
    expect(interest.matches(upsert("s2", "u1"))).toBe(true);
    expect(interest.matches(upsert("s3", "u2"))).toBe(false);
    expect(interest.matches({ type: "delete", model: "subscription", id: "s1", revision: 2 })).toBe(true);
    expect(interest.matches({ type: "delete", model: "subscription", id: "s3", revision: 2 })).toBe(false);
    expect(interest.matches({ type: "upsert", model: "user", id: "u2", revision: 1, row: ["u2", "u2@x", "U"] })).toBe(true);
    expect(interest.matches({ type: "groups", add: ["g"], remove: [] })).toBe(true);
    expect(interest.matches({ type: "invalidate", model: "subscription" })).toBe(true);
    expect(matcher(["subscription"]).matches(upsert("s3", "u2"))).toBe(true);
  });

  it("has no false negatives and few false positives", () => {
    const keys = Array.from({ length: 5000 }, (_, index) => `payment\u0000id\u0000${generateId()}-${index}`);
    const interest = new InterestMatcher(framecastSchema, { models: ["payment"], filter: buildInterestFilter(keys) });
    const payment = (id: string): SyncAction => ({ type: "delete", model: "payment", id, revision: 1 });
    for (const key of keys) expect(interest.matches(payment(key.split("\u0000")[2]!))).toBe(true);
    let falsePositives = 0;
    for (let i = 0; i < 20_000; i++) if (interest.matches(payment(generateId()))) falsePositives++;
    expect(falsePositives / 20_000).toBeLessThan(0.02);
  });

  it("refuses malformed interests", () => {
    expect(() => new InterestMatcher(framecastSchema, { models: "user" } as never)).toThrow(/interest must be/);
    expect(() => new InterestMatcher(framecastSchema, { models: [], filter: { bits: "", hashes: 7 } })).toThrow(/interest.filter/);
    expect(() => new InterestMatcher(framecastSchema, { models: [], filter: { bits: "AAAA", hashes: 99 } })).toThrow(/interest.filter/);
  });
});

describePg("interest-scoped delivery", () => {
  async function setup() {
    const fresh = await freshEngine(framecastSchema, framecastPermissions);
    cleanups.push(() => fresh.close());
    const ids = await seedFramecast(fresh.engine);
    return { ...fresh, ids };
  }

  /** A lazy, read-only staff client over HTTP; `gate` holds the answers of matching requests until released. */
  function httpClient(engine: SyncEngine, viewer: string, options: { eviction?: { maxRows: number } } = {}) {
    const handler = createFetchHandler(engine, { session: async () => ({ viewer, claims: [$staff()] }), readOnly: true });
    const pulled: SyncAction[] = [];
    const gates: { match: string; release: Promise<void> }[] = [];
    const fetch: typeof globalThis.fetch = async (input, init) => {
      const url = String(input);
      const response = await handler(new Request(url, init));
      const text = await response.text();
      if (url.includes("/pull")) for (const line of text.split("\n").filter(Boolean)) if (JSON.parse(line).t === "actions") pulled.push(...JSON.parse(line).actions);
      const gate = gates.find((entry) => url.includes(entry.match));
      if (gate) {
        gates.splice(gates.indexOf(gate), 1);
        await gate.release;
      }
      return new Response(text, { status: response.status, headers: response.headers });
    };
    const db = createDatabaseClient({ schema: framecastSchema, url: "http://sync.test/api/sync", fetch, load: "lazy", readOnly: true, syncIntervalMs: false, syncOnFocus: false, eviction: options.eviction });
    cleanups.push(() => db.$close());
    return {
      db,
      pulled,
      /** The next request whose URL contains `match` is answered (computed on the server) but held until `release()`. */
      hold(match: string) {
        let release!: () => void;
        gates.push({ match, release: new Promise<void>((resolve) => (release = resolve)) });
        return () => release();
      },
    };
  }

  it("a lazy client's pulls carry only changes to rows it holds or loads it completed", async () => {
    const { engine, ids } = await setup();
    const { db, pulled } = httpClient(engine, ids.sam);
    await db.$ready();
    await db.subscription.where({ id: ids.personal }).preload();
    expect(db.subscription.get(ids.personal)?.plan).toBe("pro");
    pulled.length = 0;

    for (let i = 0; i < 20; i++) await seats(engine, ids.adaPlan, 10 + i);
    await seats(engine, ids.personal, 7);
    await db.$sync();
    expect(pulled.filter((action) => action.type !== "groups").map((action) => (action.type === "upsert" ? action.id : action.type))).toEqual([ids.personal]);
    expect(db.subscription.get(ids.personal)?.seats).toBe(7);
    expect(db.$view.replica.tables.subscription!.rows.has(ids.adaPlan)).toBe(false);

    // A new row in a collection the client loaded completely matches by its foreign key.
    await db.payment.where({ subscriptionId: ids.personal }).preload();
    const march = generateId();
    await engine.systemWrite([{ type: "create", model: "payment", id: march, data: { id: march, subscriptionId: ids.personal, amount: "12.00", status: "paid", paidAt: Date.UTC(2026, 2, 1) } }]);
    await db.$sync();
    expect(db.payment.where({ subscriptionId: ids.personal }).count).toBe(3);

    // Deletes of held rows arrive; the row is gone.
    await engine.systemWrite([{ type: "delete", model: "payment", id: march }]);
    await db.$sync();
    expect(db.payment.get(march)).toBeUndefined();
  });

  it("changes made between a load's snapshot and the pull that first carries its rows still arrive (interest.from)", async () => {
    const { engine, ids } = await setup();
    const { db, hold } = httpClient(engine, ids.sam);
    await db.$ready();
    await db.$sync();

    // The load is answered at position P, but its answer reaches the client only after a pull that didn't carry the
    // row and already passed a change to it.
    const releaseLoad = hold("/partial");
    const loading = db.subscription.where({ id: ids.adaPlan }).preload();
    await new Promise((resolve) => setTimeout(resolve, 50));
    await seats(engine, ids.adaPlan, 42);
    await db.$sync();
    releaseLoad();
    await loading;
    expect(db.subscription.get(ids.adaPlan)?.seats).toBe(1);
    await db.$sync();
    expect(db.subscription.get(ids.adaPlan)?.seats).toBe(42);
  });

  it("a live connection follows the rows its client keeps: loaded rows update, others never arrive, evicted ones stop", async () => {
    const { engine, ids } = await setup();
    const packets: SyncPacket[] = [];
    const staff = await connectClient(engine, { viewer: ids.sam, claims: [$staff()], load: "lazy", eviction: { maxRows: 1_000 } });
    cleanups.push(() => staff.disconnect());
    const original = staff.connection.options.send;
    (staff.connection.options as { send: (packet: SyncPacket) => void }).send = (packet) => {
      packets.push(packet);
      original(packet);
    };
    const db = staff.db;
    await db.subscription.where({ id: ids.personal }).preload();
    await until(() => staff.connection.interest !== null);
    packets.length = 0;

    await seats(engine, ids.adaPlan, 5);
    await seats(engine, ids.personal, 6);
    await engine.idle();
    await until(() => db.subscription.get(ids.personal)?.seats === 6);
    const ids_ = packets.flatMap((packet) => packet.actions.map((action) => ("id" in action ? action.id : action.type)));
    expect(ids_).not.toContain(ids.adaPlan);
    expect(ids_).toContain(ids.personal);
  });

  it("a live connection catches up rows loaded at a position before what it already received", async () => {
    const { engine, ids } = await setup();
    let loaded: LoadResult | null = null;
    const staff = await connectClient(engine, { viewer: ids.sam, claims: [$staff()], load: "lazy" });
    cleanups.push(() => staff.disconnect());
    // Read Ada's subscription at the current position, then change it before the client sees the answer.
    loaded = await engine.partialMany(staff.connection.session, [{ model: "subscription", field: "id", key: ids.adaPlan }]);
    await seats(engine, ids.adaPlan, 99);
    await engine.idle();
    const ticket = staff.db.$view.replica.beginLoad();
    staff.db.$view.replica.finishLoad(ticket, { ...loaded, covered: [...loaded.covered, { model: "subscription", field: "id", key: ids.adaPlan }] });
    staff.db.$view.flushChanges();
    expect(staff.db.subscription.get(ids.adaPlan)?.seats).toBe(1);
    await until(() => staff.db.subscription.get(ids.adaPlan)?.seats === 99);
  });

  it("over a WebSocket: interest in the hello, interest messages acknowledged, only kept rows delivered", async () => {
    const { engine, ids } = await setup();
    const syncServer = createSyncServer(engine, {
      session: (request) => {
        const token = requestToken(request);
        return token ? { viewer: token, claims: [$staff()] } : null;
      },
      start: false,
    });
    const server = createServer((request, response) => syncServer.middleware(request, response));
    syncServer.attachWebSocket(server);
    await new Promise<void>((resolve) => server.listen(0, resolve));
    cleanups.push(async () => {
      await syncServer.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });
    const messages: { t: string; packet?: SyncPacket }[] = [];
    const sent: { t: string }[] = [];
    class RecordingWebSocket extends NodeWebSocket {
      constructor(url: string | URL) {
        super(url);
        this.addEventListener("message", (event) => messages.push(JSON.parse(String(event.data))));
      }
      override send(data: string) {
        sent.push(JSON.parse(data));
        super.send(data);
      }
    }
    const port = (server.address() as AddressInfo).port;
    const db = createDatabaseClient({
      schema: framecastSchema,
      url: `http://127.0.0.1:${port}/api/sync`,
      live: true,
      load: "lazy",
      token: () => ids.sam,
      WebSocket: RecordingWebSocket as unknown as typeof WebSocket,
      reconnect: { minDelayMs: 20, maxDelayMs: 100 },
    });
    cleanups.push(() => db.$close());
    await db.$ready();
    await db.subscription.where({ id: ids.personal }).preload();
    await until(() => messages.some((message) => message.t === "interest"));
    expect(sent.find((message) => message.t === "interest")).toMatchObject({ interest: { models: expect.arrayContaining(["subscription"]) } });

    messages.length = 0;
    await seats(engine, ids.adaPlan, 5);
    await seats(engine, ids.personal, 6);
    await until(() => db.subscription.get(ids.personal)?.seats === 6);
    const delivered = messages.flatMap((message) => message.packet?.actions.map((action) => ("id" in action ? action.id : action.type)) ?? []);
    expect(delivered).not.toContain(ids.adaPlan);
    expect(delivered).toContain(ids.personal);
  });
});
