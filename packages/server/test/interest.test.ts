import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { WebSocket as NodeWebSocket } from "ws";
import { afterEach, expect, it } from "vitest";
import { createDatabaseClient } from "@clientdb/client";
import type { SyncAction, SyncPacket } from "@clientdb/core";
import { generateId } from "@clientdb/schema";
import { connectClient, createFetchHandler, createSyncServer, requestToken, type SyncEngine } from "@clientdb/server";
import { staffClaim, framecastPermissions, framecastSchema, seedFramecast } from "./framecast";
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

const rowIds = (actions: readonly SyncAction[]) => actions.flatMap((action) => ("id" in action ? [action.id as string] : []));

describePg("interest-scoped delivery", () => {
  async function setup() {
    const fresh = await freshEngine(framecastSchema, framecastPermissions);
    cleanups.push(() => fresh.close());
    const ids = await seedFramecast(fresh.engine);
    return { ...fresh, ids };
  }

  /** A lazy, read-only staff client over HTTP; `hold` keeps the answer of a matching request until released. */
  function httpClient(engine: SyncEngine, viewer: string) {
    const newHandler = () => createFetchHandler(engine, { session: async () => ({ viewer, claims: [staffClaim(true)] }), readOnly: true });
    let handler = newHandler();
    const pulled: SyncAction[] = [];
    const pulls: { body: Record<string, unknown>; first: string }[] = [];
    const gates: { match: string; release: Promise<void> }[] = [];
    const fetch: typeof globalThis.fetch = async (input, init) => {
      const url = String(input);
      const response = await handler(new Request(url, init));
      const text = await response.text();
      if (url.includes("/pull")) {
        pulls.push({ body: JSON.parse(String(init?.body)), first: JSON.parse(text.split("\n")[0]!).type });
        for (const line of text.split("\n").filter(Boolean)) {
          const message = JSON.parse(line);
          if (message.type === "actions") pulled.push(...message.actions);
        }
      }
      const gate = gates.find((entry) => url.includes(entry.match));
      if (gate) {
        gates.splice(gates.indexOf(gate), 1);
        await gate.release;
      }
      return new Response(text, { status: response.status, headers: response.headers });
    };
    const db = createDatabaseClient({ schema: framecastSchema, url: "http://sync.test/api/sync", fetch, load: "lazy", readOnly: true, syncIntervalMs: false, syncOnFocus: false });
    cleanups.push(() => db.$close());
    return {
      db,
      pulled,
      pulls,
      /** Another server instance answers from now on (an empty interest cache). */
      restartServer() {
        handler = newHandler();
      },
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
    expect(rowIds(pulled)).toEqual([ids.personal]);
    expect(db.subscription.get(ids.personal)?.seats).toBe(7);
    expect(db.subscription.get(ids.adaPlan)).toBeUndefined();

    // A new row in a collection the client loaded completely matches by its foreign key.
    await db.payment.where({ subscriptionId: ids.personal }).preload();
    const march = generateId();
    await engine.systemWrite([{ type: "create", model: "payment", id: march, data: { id: march, subscriptionId: ids.personal, amount: "12.00", status: "paid", paidAt: Date.UTC(2026, 2, 1) } }]);
    await db.$sync();
    expect(db.payment.where({ subscriptionId: ids.personal }).count).toBe(3);

    await engine.systemWrite([{ type: "delete", model: "payment", id: march }]);
    await db.$sync();
    expect(db.payment.get(march)).toBeUndefined();
  });

  it("an HTTP pull names an unchanged interest by its hash and sends only what changed; another server asks once for the set", async () => {
    const { engine, ids } = await setup();
    const { db, pulls, restartServer } = httpClient(engine, ids.sam);
    await db.$ready();
    await db.subscription.where({ id: ids.personal }).preload();
    await db.$sync();
    pulls.length = 0;

    await db.$sync();
    expect(pulls[0]!.body.interest).toBeUndefined();
    expect(pulls[0]!.body.interestChange).toBeUndefined();
    expect(pulls[0]!.body.interestHash).toEqual(expect.any(String));

    await db.subscription.where({ id: ids.adaPlan }).preload();
    pulls.length = 0;
    await db.$sync();
    expect(pulls[0]!.body.interest).toBeUndefined();
    expect((pulls[0]!.body.interestChange as { add: string[] }).add).toContain(`subscription:${ids.adaPlan}`);

    restartServer();
    pulls.length = 0;
    await seats(engine, ids.adaPlan, 77);
    await db.$sync();
    expect(pulls.map((pull) => pull.first)).toEqual(["interestUnknown", "meta"]);
    expect(pulls[1]!.body.interest).toEqual(expect.arrayContaining([`subscription:${ids.personal}`, `subscription:${ids.adaPlan}`]));
    expect(db.subscription.get(ids.adaPlan)?.seats).toBe(77);
  });

  it("changes made between a load's snapshot and the pull that first carries its rows still arrive", async () => {
    const { engine, ids } = await setup();
    const { db, hold } = httpClient(engine, ids.sam);
    await db.$ready();
    await db.$sync();

    // The load is answered at stamp P, but reaches the client only after a pull that passed a change to the row.
    const releaseLoad = hold("/partial");
    const loading = db.subscription.where({ id: ids.adaPlan }).preload();
    await new Promise((resolve) => setTimeout(resolve, 50));
    const before = db.$view.replica.cursor;
    await seats(engine, ids.adaPlan, 42);
    // `$sync` also waits for the held load: the pull alone moves the stream past the change.
    const syncing = db.$sync();
    await until(() => db.$view.replica.cursor > before);
    releaseLoad();
    await loading;
    await syncing;
    await db.$sync();
    expect(db.subscription.get(ids.adaPlan)?.seats).toBe(42);
  });

  it("a live connection follows the rows its client keeps: loaded rows update, others never arrive", async () => {
    const { engine, ids } = await setup();
    const packets: SyncPacket[] = [];
    const staff = await connectClient(engine, { viewer: ids.sam, claims: [staffClaim(true)], load: "lazy", eviction: { maxRows: 1_000 } });
    cleanups.push(() => staff.disconnect());
    const original = staff.connection.options.send;
    (staff.connection.options as { send: (packet: SyncPacket) => void }).send = (packet) => {
      packets.push(packet);
      original(packet);
    };
    const db = staff.db;
    await db.subscription.where({ id: ids.personal }).preload();
    packets.length = 0;

    await seats(engine, ids.adaPlan, 5);
    await seats(engine, ids.personal, 6);
    await engine.idle();
    await until(() => db.subscription.get(ids.personal)?.seats === 6);
    const delivered = packets.flatMap((packet) => rowIds(packet.actions));
    expect(delivered).not.toContain(ids.adaPlan);
    expect(delivered).toContain(ids.personal);
  });

  it("a live connection catches up rows loaded at a stamp before what it already received", async () => {
    const { engine, ids } = await setup();
    const staff = await connectClient(engine, { viewer: ids.sam, claims: [staffClaim(true)], load: "lazy" });
    cleanups.push(() => staff.disconnect());
    await staff.db.subscription.where({ id: ids.personal }).preload();
    // The answer is read, then the row changes and the stream passes the change before the client sees the answer.
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const partialMany = engine.partialMany.bind(engine);
    engine.partialMany = (async (...args: Parameters<typeof partialMany>) => {
      const answer = await partialMany(...args);
      await held;
      return answer;
    }) as typeof engine.partialMany;
    const loading = staff.db.subscription.where({ id: ids.adaPlan }).preload();
    await new Promise((resolve) => setTimeout(resolve, 50));
    await seats(engine, ids.adaPlan, 99);
    await seats(engine, ids.personal, 8);
    await until(() => staff.db.subscription.get(ids.personal)?.seats === 8);
    release();
    await loading;
    await until(() => staff.db.subscription.get(ids.adaPlan)?.seats === 99);
  });

  it("over a WebSocket: interest in the hello and interest messages, only kept rows delivered", async () => {
    const { engine, ids } = await setup();
    const syncServer = createSyncServer(engine, {
      session: (request) => {
        const token = requestToken(request);
        return token ? { viewer: token, claims: [staffClaim(true)] } : null;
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
    const messages: { type: string; packet?: SyncPacket }[] = [];
    const sent: { type: string; add?: string[] }[] = [];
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
    await until(() => sent.some((message) => message.type === "interest"));
    expect(sent.filter((message) => message.type === "interest").flatMap((message) => message.add ?? [])).toContain(`subscription:${ids.personal}`);

    messages.length = 0;
    await seats(engine, ids.adaPlan, 5);
    await seats(engine, ids.personal, 6);
    await until(() => db.subscription.get(ids.personal)?.seats === 6);
    const delivered = messages.flatMap((message) => (message.packet ? rowIds(message.packet.actions) : []));
    expect(delivered).not.toContain(ids.adaPlan);
    expect(delivered).toContain(ids.personal);
  });
});
