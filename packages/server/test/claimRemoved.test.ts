import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, expect, it, vi } from "vitest";
import { WebSocket as NodeWebSocket } from "ws";
import { createDatabaseClient } from "@clientdb/client";
import { createSyncServer, requestToken } from "@clientdb/server";
import { staffClaim, framecastPermissions, framecastSchema, seedFramecast } from "./framecast";
import { describePg, freshEngine } from "./pg";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

describePg("a claim the session loses between requests", () => {
  it("a live lazy client drops what only the claim granted and settles", async () => {
    const env = await freshEngine(framecastSchema, framecastPermissions);
    cleanups.push(env.close);
    const ids = await seedFramecast(env.engine);
    await env.engine.idle();
    // The session is resolved on every request: the staff claim follows an allowlist that can change.
    let staff = true;
    // Sessions are checked again every second on open sockets.
    const sync = createSyncServer(env.engine, { session: (request) => ({ viewer: requestToken(request)!, claims: [staffClaim(staff)], load: "lazy" }), tokens: { secret: "x".repeat(32), ttlSeconds: 1 } });
    const server: Server = createServer();
    sync.attach(server);
    await new Promise<void>((resolve) => server.listen(0, resolve));
    cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
    cleanups.push(() => sync.close());
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/sync`;
    const calls: string[] = [];
    const db = createDatabaseClient({
      schema: framecastSchema,
      url,
      live: true,
      load: "lazy",
      token: () => ids.sam,
      fetch: (input, init) => {
        calls.push(new URL(String(input)).pathname.split("/").pop()!);
        return fetch(input, init);
      },
    });
    cleanups.push(() => db.$close());
    await db.$ready();

    // Staff read Olga's personal subscription; Sam is in no team, so only the claim grants it.
    db.subscription.where({ id: ids.personal }).all;
    await db.$sync();
    await db.$sync();
    expect(db.subscription.get(ids.personal)).toBeTruthy();

    // Writes keep the stream ahead of every answer's position, as in production.
    let writing = true;
    const writes = (async () => {
      for (let i = 0; writing; i++) {
        await env.engine.systemWrite([{ type: "update", model: "user", id: ids.max, data: { name: `Max ${i}` } }]);
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
    })();
    cleanups.push(async () => {
      writing = false;
      await writes;
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    staff = false;
    calls.length = 0;
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    await Promise.race([db.$sync(), new Promise((_, reject) => setTimeout(() => reject(new Error(`$sync didn't settle: ${calls.join(" ")}`)), 5_000))]);
    await db.$sync();
    expect(db.subscription.get(ids.personal)).toBeUndefined();
    expect(db.$tokens.has("claim:staff|*")).toBe(false);
    const revalidations = calls.filter((call) => call === "revalidate").length;
    calls.length = 0;
    await new Promise((resolve) => setTimeout(resolve, 500));
    await db.$sync();
    expect(revalidations).toBeLessThanOrEqual(3);
    expect(calls.filter((call) => call === "revalidate")).toEqual([]);
  });

  it("a client whose socket session still holds a claim the requests' sessions lost doesn't revalidate forever", async () => {
    // Statements over one row are logged as bulk invalidations, which lazy clients revalidate.
    const env = await freshEngine(framecastSchema, framecastPermissions, { bulkRows: 1 });
    cleanups.push(env.close);
    const ids = await seedFramecast(env.engine);
    await env.engine.idle();
    // The socket's session is checked again only after the default 5 minutes; every HTTP request resolves it afresh.
    let staff = true;
    const sync = createSyncServer(env.engine, { session: (request) => ({ viewer: requestToken(request)!, claims: [staffClaim(staff)], load: "lazy" }) });
    const server: Server = createServer();
    sync.attach(server);
    await new Promise<void>((resolve) => server.listen(0, resolve));
    cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
    cleanups.push(() => sync.close());
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/sync`;
    const calls: string[] = [];
    const db = createDatabaseClient({
      schema: framecastSchema,
      url,
      live: true,
      load: "lazy",
      token: () => ids.sam,
      fetch: (input, init) => {
        calls.push(new URL(String(input)).pathname.split("/").pop()!);
        return fetch(input, init);
      },
    });
    cleanups.push(() => db.$close());
    await db.$ready();
    db.subscription.where({ id: ids.personal }).all;
    await db.$sync();
    await db.$sync();
    expect(db.subscription.get(ids.personal)).toBeTruthy();

    let writing = true;
    const writes = (async () => {
      for (let i = 0; writing; i++) {
        await env.engine.systemWrite([{ type: "update", model: "user", id: ids.max, data: { name: `Max ${i}` } }]);
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
    })();
    cleanups.push(async () => {
      writing = false;
      await writes;
    });
    staff = false;
    calls.length = 0;
    await env.pool.query(`UPDATE "m_subscription" SET seats = seats + 1`);
    await new Promise((resolve) => setTimeout(resolve, 2_000));
    await new Promise((resolve) => setTimeout(resolve, 3_000));
    const revalidations = calls.filter((call) => call === "revalidate").length;
    expect(revalidations).toBeLessThanOrEqual(3);
    await Promise.race([db.$sync(), new Promise((_, reject) => setTimeout(() => reject(new Error(`$sync didn't settle: ${calls.join(" ")}`)), 5_000))]);
    // The requests' session is the truth for what the client may hold.
    expect(db.subscription.get(ids.personal)).toBeUndefined();
  });

  // Screen Studio's dashboard: the cookie switches from an admin token to a plain one for the same user, then `$sync()`.
  it.each([true, false])("a client whose token switches from admin to plain settles at once (live %s)", async (live) => {
    const env = await freshEngine(framecastSchema, framecastPermissions);
    cleanups.push(env.close);
    const ids = await seedFramecast(env.engine);
    await env.engine.idle();
    const sync = createSyncServer(env.engine, {
      session: (request) => {
        const token = requestToken(request)!;
        return { viewer: token.replace(/:admin$/, ""), claims: [staffClaim(token.endsWith(":admin"))], load: "lazy" };
      },
      // Open sockets check their session again every second.
      tokens: { secret: "x".repeat(32), ttlSeconds: 1 },
    });
    const server: Server = createServer();
    sync.attach(server);
    await new Promise<void>((resolve) => server.listen(0, resolve));
    cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
    cleanups.push(() => sync.close());
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/sync`;
    const calls: string[] = [];
    let token = `${ids.sam}:admin`;
    const db = createDatabaseClient({
      schema: framecastSchema,
      url,
      live,
      load: "lazy",
      token: () => token,
      fetch: (input, init) => {
        calls.push(new URL(String(input)).pathname.split("/").pop()!);
        return fetch(input, init);
      },
    });
    cleanups.push(() => db.$close());
    await db.$ready();
    // The dashboard holds the viewer's own row, readable both as staff and as themselves.
    db.subscription.where({ id: ids.personal }).all;
    db.user.where({ id: ids.sam }).all;
    await db.$sync();
    await db.$sync();
    expect(db.subscription.get(ids.personal)).toBeTruthy();
    expect(db.user.get(ids.olga)).toBeTruthy();
    expect(db.user.get(ids.sam)).toBeTruthy();

    token = ids.sam;
    calls.length = 0;
    // The app reads on: the answer comes back at the position the pull ended at, nothing having been logged since.
    db.user.where({ id: ids.ada }).all;
    const settled = () => Promise.race([db.$sync(), new Promise((_, reject) => setTimeout(() => reject(new Error(`$sync didn't settle after ${calls.length} calls: ${calls.slice(0, 12).join(" ")}`)), 3_000))]);
    await settled();
    // A socket's session is the old one until its next check.
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    await settled();
    expect(db.subscription.get(ids.personal)).toBeUndefined();
    expect(db.user.get(ids.olga)).toBeUndefined();
    expect(db.user.get(ids.sam)).toBeTruthy();
    expect(db.$tokens.has("claim:staff|*")).toBe(false);
    expect(calls.filter((call) => call === "revalidate").length).toBeLessThanOrEqual(3);
    await settled();
    calls.length = 0;
    await new Promise((resolve) => setTimeout(resolve, 500));
    await settled();
    expect(calls.filter((call) => call === "revalidate" || call === "partial")).toEqual([]);
  });

  // The socket keeps the cookie it opened with; the app's requests carry the new one.
  it("a live socket whose session differs from the requests' after a cookie switch reconnects, and gets nothing the new session can't read", async () => {
    const env = await freshEngine(framecastSchema, framecastPermissions);
    cleanups.push(env.close);
    const ids = await seedFramecast(env.engine);
    await env.engine.idle();
    const cookieSession = (cookie: string | undefined) => {
      const role = /role=(\w+)/.exec(cookie ?? "")?.[1];
      return { viewer: ids.sam, claims: [staffClaim(role === "admin")], load: "lazy" as const };
    };
    const sync = createSyncServer(env.engine, { session: (request) => cookieSession(request.headers.cookie) });
    const server: Server = createServer();
    sync.attach(server);
    await new Promise<void>((resolve) => server.listen(0, resolve));
    cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
    cleanups.push(() => sync.close());
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/sync`;
    let cookie = "role=admin";
    const calls: string[] = [];
    const sockets: { cookie: string; closedWith: number | null }[] = [];
    // A browser sends the cookie it has on the socket's upgrade request too.
    class CookieWebSocket extends NodeWebSocket {
      constructor(address: string | URL) {
        super(address, { headers: { cookie } });
        const socket = { cookie, closedWith: null as number | null };
        sockets.push(socket);
        this.on("close", (code) => (socket.closedWith = code));
      }
    }
    const db = createDatabaseClient({
      schema: framecastSchema,
      url,
      live: true,
      load: "lazy",
      WebSocket: CookieWebSocket as unknown as typeof globalThis.WebSocket,
      fetch: (input, init) => {
        calls.push(new URL(String(input)).pathname.split("/").pop()!);
        return fetch(input, { ...init, headers: { ...(init?.headers as Record<string, string>), cookie } });
      },
    });
    cleanups.push(() => db.$close());
    await db.$ready();
    db.subscription.where({ id: ids.personal }).all;
    db.user.where({ id: ids.sam }).all;
    await db.$sync();
    await db.$sync();
    expect(db.subscription.get(ids.personal)).toBeTruthy();
    expect(db.$tokens.has("claim:staff|*")).toBe(true);
    expect(sockets).toHaveLength(1);

    cookie = "role=plain";
    calls.length = 0;
    db.user.where({ id: ids.ada }).all;
    const deadline = Date.now() + 3_000;
    while ((db.$tokens.has("claim:staff|*") || db.subscription.get(ids.personal) || sockets.at(-1)!.cookie !== "role=plain" || db.$status !== "online") && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
    await Promise.race([db.$sync(), new Promise((_, reject) => setTimeout(() => reject(new Error(`$sync didn't settle: ${calls.join(" ")}`)), 3_000))]);
    expect(db.$tokens.has("claim:staff|*")).toBe(false);
    expect(db.subscription.get(ids.personal)).toBeUndefined();
    expect(db.user.get(ids.sam)).toBeTruthy();
    // The server closed the socket opened with the admin cookie; the client reconnected with the plain one.
    expect(sockets[0]).toEqual({ cookie: "role=admin", closedWith: 4409 });
    expect(sockets.at(-1)).toMatchObject({ cookie: "role=plain", closedWith: null });

    // A staff-only change reaches the client neither as a row nor as a request it must make.
    calls.length = 0;
    await env.engine.systemWrite([{ type: "update", model: "subscription", id: ids.personal, data: { plan: "enterprise" } }]);
    await env.engine.idle();
    await db.$sync();
    expect(db.subscription.get(ids.personal)).toBeUndefined();
    expect(calls.filter((call) => call === "revalidate" || call === "partial")).toEqual([]);
  });

  // The socket is served by another instance than the requests, which can't tell it the session changed.
  it("a client reconnects its socket on another instance when answers show another session than the socket's", async () => {
    const env = await freshEngine(framecastSchema, framecastPermissions);
    cleanups.push(env.close);
    const ids = await seedFramecast(env.engine);
    await env.engine.idle();
    const options = {
      session: (request: { headers: Record<string, string | string[] | undefined> }) => ({ viewer: ids.sam, claims: [staffClaim(/role=admin/.test(String(request.headers.cookie ?? "")))], load: "lazy" as const }),
      tokens: { secret: "x".repeat(32) },
    };
    const listen = async () => {
      const sync = createSyncServer(env.engine, options);
      const server: Server = createServer();
      sync.attach(server);
      await new Promise<void>((resolve) => server.listen(0, resolve));
      cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
      cleanups.push(() => sync.close());
      return `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/sync`;
    };
    const requests = await listen();
    const live = await listen();
    let cookie = "role=admin";
    const calls: string[] = [];
    const db = createDatabaseClient({
      schema: framecastSchema,
      url: requests,
      live: { url: live },
      load: "lazy",
      WebSocket: NodeWebSocket as unknown as typeof globalThis.WebSocket,
      fetch: (input, init) => {
        calls.push(new URL(String(input)).pathname.split("/").pop()!);
        return fetch(input, { ...init, headers: { ...(init?.headers as Record<string, string>), cookie } });
      },
    });
    cleanups.push(() => db.$close());
    await db.$ready();
    db.subscription.where({ id: ids.personal }).all;
    db.user.where({ id: ids.sam }).all;
    await db.$sync();
    await db.$sync();
    expect(db.subscription.get(ids.personal)).toBeTruthy();

    cookie = "role=plain";
    calls.length = 0;
    db.user.where({ id: ids.ada }).all;
    const deadline = Date.now() + 3_000;
    while (calls.filter((call) => call === "token").length < 1 || db.$status !== "online") {
      if (Date.now() > deadline) throw new Error(`no reconnect: ${calls.join(" ")}`);
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    await db.$sync();
    expect(db.$tokens.has("claim:staff|*")).toBe(false);
    expect(db.subscription.get(ids.personal)).toBeUndefined();
    calls.length = 0;
    await env.engine.systemWrite([{ type: "update", model: "subscription", id: ids.personal, data: { plan: "enterprise" } }]);
    await env.engine.idle();
    await db.$sync();
    expect(db.subscription.get(ids.personal)).toBeUndefined();
    expect(calls).toEqual([]);
  });

  // Revocation on the server while the client is idle: no requests, so only the socket's own session check sees it.
  it.each(["demoted", "revoked"] as const)("an idle live socket whose session the server %s stops getting staff writes after one check interval", async (outcome) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldAdvanceTime: true });
    cleanups.push(() => {
      vi.useRealTimers();
    });
    const env = await freshEngine(framecastSchema, framecastPermissions);
    cleanups.push(env.close);
    const ids = await seedFramecast(env.engine);
    await env.engine.idle();
    // The cookie never changes; the server's allowlist (or session store) does.
    let allowlisted = true;
    let revoked = false;
    const sync = createSyncServer(env.engine, {
      session: (request) => (revoked || !/session=sam/.test(String(request.headers.cookie)) ? null : { viewer: ids.sam, claims: [staffClaim(allowlisted)], load: "lazy" }),
    });
    const server: Server = createServer();
    sync.attach(server);
    await new Promise<void>((resolve) => server.listen(0, resolve));
    cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
    cleanups.push(() => sync.close());
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/sync`;
    const sockets: { closedWith: number | null; frames: string[] }[] = [];
    class CookieWebSocket extends NodeWebSocket {
      constructor(address: string | URL) {
        super(address, { headers: { cookie: "session=sam" } });
        const socket = { closedWith: null as number | null, frames: [] as string[] };
        sockets.push(socket);
        this.on("message", (data) => socket.frames.push(String(data)));
        this.on("close", (code) => (socket.closedWith = code));
      }
    }
    const calls: string[] = [];
    const db = createDatabaseClient({
      schema: framecastSchema,
      url,
      live: true,
      load: "lazy",
      WebSocket: CookieWebSocket as unknown as typeof globalThis.WebSocket,
      fetch: (input, init) => {
        calls.push(new URL(String(input)).pathname.split("/").pop()!);
        return fetch(input, { ...init, headers: { ...(init?.headers as Record<string, string>), cookie: "session=sam" } });
      },
    });
    cleanups.push(() => db.$close());
    await db.$ready();
    db.subscription.where({ id: ids.personal }).all;
    await db.$sync();
    await db.$sync();
    expect(db.subscription.get(ids.personal)).toBeTruthy();
    const socket = sockets[0]!;
    await env.engine.systemWrite([{ type: "update", model: "subscription", id: ids.personal, data: { plan: "team" } }]);
    await env.engine.idle();
    await db.$sync();
    expect(socket.frames.some((frame) => frame.includes(ids.personal) && frame.includes("team"))).toBe(true);

    if (outcome === "demoted") allowlisted = false;
    else revoked = true;
    calls.length = 0;
    // Nothing happens before the check: the old session stands until then.
    await vi.advanceTimersByTimeAsync(299_000);
    expect(db.$tokens.has("claim:staff|*")).toBe(true);
    await vi.advanceTimersByTimeAsync(1_500);
    const deadline = Date.now() + 3_000;
    while ((outcome === "demoted" ? db.$tokens.has("claim:staff|*") : socket.closedWith === null) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
    if (outcome === "demoted") {
      expect(db.$tokens.has("claim:staff|*")).toBe(false);
      expect(db.subscription.get(ids.personal)).toBeUndefined();
      expect(socket.closedWith).toBeNull();
    } else {
      expect(socket.closedWith).toBe(4401);
    }
    expect(calls.filter((call) => call !== "partial" && call !== "revalidate")).toEqual([]);

    // Staff writes stop arriving on any socket of this client.
    const framesBefore = sockets.map((each) => each.frames.length);
    await env.engine.systemWrite([{ type: "update", model: "subscription", id: ids.personal, data: { plan: "enterprise" } }]);
    await env.engine.idle();
    await new Promise((resolve) => setTimeout(resolve, 200));
    const later = sockets.flatMap((each, index) => each.frames.slice(framesBefore[index] ?? 0));
    expect(later.filter((frame) => frame.includes(ids.personal))).toEqual([]);
    // A revoked session reaches nothing, not even an eviction: the client keeps its copy and reports `Unauthorized`.
    if (outcome === "demoted") expect(db.subscription.get(ids.personal)).toBeUndefined();
  });
});
