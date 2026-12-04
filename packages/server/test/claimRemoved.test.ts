import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, expect, it } from "vitest";
import { createDatabaseClient } from "@clientdb/client";
import { createSyncServer, requestToken } from "@clientdb/server";
import { $staff, framecastPermissions, framecastSchema, seedFramecast } from "./framecast";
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
    const sync = createSyncServer(env.engine, { session: (request) => ({ viewer: requestToken(request)!, claims: [$staff(staff)], load: "lazy" }), tokens: { secret: "x".repeat(32), ttlSeconds: 1 } });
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
    const sync = createSyncServer(env.engine, { session: (request) => ({ viewer: requestToken(request)!, claims: [$staff(staff)], load: "lazy" }) });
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
    await env.pool.query(`UPDATE "m_subscription" SET plan = plan`);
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
        return { viewer: token.replace(/:admin$/, ""), claims: [$staff(token.endsWith(":admin"))], load: "lazy" };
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
});
