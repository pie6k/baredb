// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { afterEach, expect, it, vi } from "vitest";
import { createDatabaseClient, indexedDb } from "@clientdb/client";
import { type StreamMessage } from "@clientdb/core";
import { issuesSchema } from "@clientdb/fixtures";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0)) await c();
});

const tick = () => new Promise((resolve) => setTimeout(resolve, 10));

/**
 * A server whose verified viewer is `state.viewer`: bootstraps answer that viewer's own user row, pulls
 * answer nothing new. Records the requested URLs.
 */
function fakeServer(state: { viewer: string | null } = { viewer: "alice" }) {
  const urls: string[] = [];
  const fetch: typeof globalThis.fetch = async (input) => {
    const url = String(input);
    // Every request names the client's model hashes; these tests are about the rest of the address.
    urls.push(url.replace(/[?&]modelHashes=[^&]*/, (match) => (match.startsWith("?") ? "?" : "")).replace(/\?$/, "").replace("?&", "?"));
    const viewer = state.viewer === null ? null : { model: "user", id: state.viewer };
    const meta: StreamMessage = { type: "meta", syncId: "1", tokens: state.viewer ? [`user:${state.viewer}`] : [], planHash: "", schema: issuesSchema.id, compatibility: "current", viewer, claims: {}, readOnly: viewer === null, limits: { loads: 1000, forceSyncIds: 100, bodyBytes: 16777216 } };
    const lines: StreamMessage[] = url.includes("/bootstrap")
      ? [meta, ...(state.viewer ? [{ type: "rows" as const, model: "user", rows: [[state.viewer, state.viewer.toUpperCase(), 1, [`user|${state.viewer}`]]] }] : []), { type: "end", syncId: "1" }]
      : [meta, { type: "end", syncId: "1", confirmed: [], rejected: [] }];
    return new Response(lines.map((l) => `${JSON.stringify(l)}\n`).join(""), { headers: { "content-type": "application/x-ndjson" } });
  };
  return { urls, fetch, state };
}

const start = (options: { url?: string; fetch: typeof globalThis.fetch; storage?: ReturnType<typeof indexedDb> }) => {
  const db = createDatabaseClient({ schema: issuesSchema, focusTarget: new EventTarget(), ...options });
  cleanups.push(() => db.$close());
  return db;
};

it("resolves a relative url against the page location", async () => {
  const server = fakeServer();
  const db = start({ url: "/api/sync", fetch: server.fetch });
  await db.$ready();
  expect(server.urls[0]).toBe(`${location.origin}/api/sync/bootstrap`);
  expect(db.$status).toBe("online");
});

it("defaults the url to /api/sync", async () => {
  const server = fakeServer();
  const db = start({ fetch: server.fetch });
  await db.$ready();
  expect(server.urls[0]).toBe(`${location.origin}/api/sync/bootstrap`);
});

it("keeps absolute urls and strips a trailing slash", async () => {
  const server = fakeServer();
  await start({ url: "https://sync.example.com/v1/", fetch: server.fetch }).$ready();
  expect(server.urls[0]).toBe("https://sync.example.com/v1/bootstrap");
});

it("can be created without a page location (SSR) and explains a relative url on first use", async () => {
  const original = Object.getOwnPropertyDescriptor(globalThis, "location");
  Object.defineProperty(globalThis, "location", { value: undefined, configurable: true });
  try {
    const db = createDatabaseClient({ schema: issuesSchema, url: "/api/sync", fetch: fakeServer().fetch, onError: () => {} });
    await expect(db.$ready()).rejects.toThrow(/relative.*absolute URL/);
  } finally {
    if (original) Object.defineProperty(globalThis, "location", original);
  }
});

it("does no IO when created and starts on first use", async () => {
  const server = fakeServer();
  const db = start({ fetch: server.fetch });
  await tick();
  expect(server.urls).toEqual([]);
  expect(db.user.all).toEqual([]);
  await tick();
  expect(server.urls[0]).toBe(`${location.origin}/api/sync/bootstrap`);
});

it("knows the viewer the server verified", async () => {
  const server = fakeServer();
  const db = start({ fetch: server.fetch });
  expect(db.$viewerId).toBeNull();
  await db.$ready();
  expect(db.$viewerId).toBe("alice");
  expect((db.$viewer as { name?: string } | null)?.name).toBe("ALICE");
});

it("deletes stored data of another viewer and loads the new viewer's", async () => {
  const name = `viewer-switch-${Math.random()}`;
  const server = fakeServer({ viewer: "alice" });
  const first = createDatabaseClient({ schema: issuesSchema, fetch: server.fetch, storage: indexedDb({ name }), focusTarget: new EventTarget() });
  await first.$ready();
  await tick();
  expect(first.user.all.map((user) => user.id)).toEqual(["alice"]);
  await first.$close();

  // Bob signs in on the same browser: the stored data is Alice's, so it is shown offline-first until the
  // server says otherwise, then deleted.
  server.state.viewer = "bob";
  const second = start({ fetch: server.fetch, storage: indexedDb({ name }) });
  await second.$ready();
  await second.$sync();
  expect(second.$viewerId).toBe("bob");
  expect(second.user.all.map((user) => user.id)).toEqual(["bob"]);
});

it("$clear() deletes local data and starts again, empty, on next use", async () => {
  const name = `clear-${Math.random()}`;
  const server = fakeServer();
  const db = start({ fetch: server.fetch, storage: indexedDb({ name }) });
  await db.$ready();
  expect(db.user.count).toBe(1);
  await db.$clear();
  expect(db.$status).toBe("idle");
  expect(db.$viewerId).toBeNull();
  expect(db.$view.replica.tables.user!.rows.size).toBe(0);
  server.urls.length = 0;
  await db.$ready();
  expect(server.urls[0]).toContain("/bootstrap");
  expect(db.user.count).toBe(1);
});

it("$action runs the function, then syncs, and resolves to its result", async () => {
  const server = fakeServer();
  const db = start({ fetch: server.fetch });
  await db.$ready();
  const before = server.urls.length;
  const order: string[] = [];
  const result = await db.$action(async () => {
    order.push("action");
    return { id: "p1" };
  });
  expect(result).toEqual({ id: "p1" });
  expect(order).toEqual(["action"]);
  expect(server.urls.slice(before).some((url) => url.endsWith("/pull"))).toBe(true);
});

it("syncs every 30 s by default, only while the tab is visible", async () => {
  vi.useFakeTimers({ toFake: ["setInterval"] });
  try {
    const server = fakeServer();
    const db = start({ fetch: server.fetch });
    await db.$ready();
    const pulls = () => server.urls.filter((url) => url.endsWith("/pull")).length;
    const before = pulls();
    vi.advanceTimersByTime(30_000);
    await tick();
    expect(pulls()).toBe(before + 1);
    Object.defineProperty(document, "visibilityState", { value: "hidden", configurable: true });
    vi.advanceTimersByTime(60_000);
    await tick();
    expect(pulls()).toBe(before + 1);
    Object.defineProperty(document, "visibilityState", { value: "visible", configurable: true });
  } finally {
    vi.useRealTimers();
  }
});
