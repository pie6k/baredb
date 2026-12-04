import { afterEach, expect, it } from "vitest";
import { createDatabaseClient, NotAllowedError, SyncRequestError } from "@clientdb/client";
import { type LoadResult, type StreamMessage, type SyncAction } from "@clientdb/core";
import { issuesSchema } from "@clientdb/fixtures";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

const url = "https://sync.example.com/api/sync";
const issueRow = (id: string, title: string) => [id, "t1", title, false, null, 1, null, null];

/** Answers bootstraps and pulls for Alice; `failures` makes the next requests fail with that status. */
function fakeServer() {
  const state = { failures: [] as number[], pullActions: [] as SyncAction[], partial: { actions: [], covered: [], stamp: 1, tokens: [], planHash: "" } as LoadResult, syncId: 1 };
  const urls: string[] = [];
  const fetch: typeof globalThis.fetch = async (input) => {
    const requested = String(input);
    // Every request names the client's model hashes; these tests are about the rest of the address.
    urls.push(requested.replace(/[?&]modelHashes=[^&]*/, (match) => (match.startsWith("?") ? "?" : "")).replace(/\?$/, "").replace("?&", "?"));
    const status = state.failures.shift();
    if (status !== undefined) return new Response("unavailable", { status });
    if (requested.endsWith("/partial")) return Response.json(state.partial);
    const meta: StreamMessage = { type: "meta", syncId: String(state.syncId), tokens: ["user:alice"], planHash: "", schema: issuesSchema.id, compatibility: "current", viewer: { model: "user", id: "alice" }, claims: {}, readOnly: false, limits: { loads: 1000, forceSyncIds: 100, bodyBytes: 16777216 } };
    const lines: StreamMessage[] = requested.includes("/bootstrap")
      ? [meta, ...(requested.includes("load=lazy") ? [] : [{ type: "rows" as const, model: "user", rows: [["alice", "Alice", 1]] }]), { type: "end", syncId: String(state.syncId) }]
      : [meta, { type: "actions", actions: state.pullActions.splice(0) }, { type: "end", syncId: String(++state.syncId), confirmed: [], rejected: [] }];
    return new Response(lines.map((line) => `${JSON.stringify(line)}\n`).join(""), { headers: { "content-type": "application/x-ndjson" } });
  };
  return { state, urls, fetch };
}

function start(server: ReturnType<typeof fakeServer>, extra: { load?: "lazy" | "all"; onError?: (error: Error) => void } = {}) {
  const focusTarget = new EventTarget();
  const db = createDatabaseClient({ schema: issuesSchema, url, fetch: server.fetch, focusTarget, reconnect: { minDelayMs: 5, maxDelayMs: 20 }, onError: () => {}, ...extra });
  cleanups.push(() => db.$close());
  return { db, focusTarget };
}

async function until(condition: () => boolean, timeoutMs = 2000) {
  const begin = Date.now();
  while (!condition()) {
    if (Date.now() - begin > timeoutMs) throw new Error("timed out waiting for condition");
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
}

it("a failed first request leaves the client offline and retrying; $ready() resolves once a load succeeds", async () => {
  const server = fakeServer();
  server.state.failures.push(503, 503);
  const errors: Error[] = [];
  const { db } = start(server, { onError: (error) => errors.push(error) });
  let outcome: "pending" | "resolved" | "rejected" = "pending";
  db.$ready().then(
    () => (outcome = "resolved"),
    () => (outcome = "rejected"),
  );
  await until(() => db.$status === "offline");
  expect(outcome).toBe("pending");
  await until(() => outcome !== "pending");
  expect(outcome).toBe("resolved");
  expect(db.$status).toBe("online");
  expect(db.$viewerId).toBe("alice");
  expect(server.urls.filter((requested) => requested.endsWith("/bootstrap"))).toHaveLength(3);
  expect(errors).toHaveLength(2);
  expect(errors[0]).toBeInstanceOf(SyncRequestError);
  expect((errors[0] as SyncRequestError).status).toBe(503);
});

it("a refused session rejects $ready(), and the reconnect triggers still bring the client online later", async () => {
  const server = fakeServer();
  server.state.failures.push(401);
  const { db, focusTarget } = start(server);
  await expect(db.$ready()).rejects.toMatchObject({ status: 401 });
  expect(db.$status).toBe("offline");
  await new Promise((resolve) => setTimeout(resolve, 40));
  expect(server.urls).toHaveLength(1);
  focusTarget.dispatchEvent(new Event("focus"));
  await until(() => db.$status === "online");
  expect(db.$viewerId).toBe("alice");
});

it("an outdated client stops: $ready() rejects and nothing is retried", async () => {
  const server = fakeServer();
  server.state.failures.push(409);
  const { db } = start(server);
  await expect(db.$ready()).rejects.toThrow(/Schema mismatch/);
  expect(db.$status).toBe("outdated");
  await new Promise((resolve) => setTimeout(resolve, 40));
  expect(server.urls).toHaveLength(1);
});

it('load: "lazy" bootstraps no rows and keeps only what it loads: held rows update, deletes apply, other upserts are ignored', async () => {
  const server = fakeServer();
  const { db } = start(server, { load: "lazy" });
  await db.$ready();
  expect(server.urls[0]).toBe(`${url}/bootstrap?load=lazy`);
  expect(db.$viewerId).toBe("alice");
  expect(db.$view.replica.tables.user!.rows.size).toBe(0);

  server.state.partial = { actions: [{ type: "upsert", model: "issue", id: "i1", stamp: 1, row: issueRow("i1", "First") }], covered: [], stamp: 1, tokens: ["user:alice"], planHash: "" };
  expect(db.issue.get("i1")).toBeUndefined();
  await until(() => db.issue.get("i1") !== undefined);
  expect(server.urls.at(-1)).toBe(`${url}/partial`);

  server.state.pullActions = [
    { type: "upsert", model: "issue", id: "i1", stamp: 2, row: issueRow("i1", "Renamed") },
    { type: "upsert", model: "issue", id: "i2", stamp: 3, row: issueRow("i2", "Not loaded") },
    { type: "upsert", model: "user", id: "bob", stamp: 4, row: ["bob", "Bob"] },
  ];
  await db.$sync();
  expect(db.issue.get("i1")?.title).toBe("Renamed");
  expect(db.$view.replica.tables.issue!.rows.has("i2")).toBe(false);
  expect(db.$view.replica.tables.user!.rows.has("bob")).toBe(false);

  server.state.pullActions = [{ type: "delete", model: "issue", id: "i1", stamp: 5 }];
  await db.$sync();
  expect(db.$view.replica.tables.issue!.rows.get("i1")?.visible ?? false).toBe(false);
});

it('load: "all" asks for every model, and a session that refuses it stops the client with NotAllowedError', async () => {
  const server = fakeServer();
  const refusing: typeof globalThis.fetch = async (input, init) => {
    if (String(input).includes("/bootstrap") && String(input).includes("load=all")) {
      return Response.json({ type: "error", code: "NotAllowed", permission: "load", message: 'this session may download at most load: "lazy"' }, { status: 403 });
    }
    return server.fetch(input, init);
  };
  const { db } = start({ ...server, fetch: refusing }, { load: "all" });
  const error = await db.$ready().then(
    () => null,
    (rejection: unknown) => rejection,
  );
  expect(error).toBeInstanceOf(NotAllowedError);
  expect(error).toBeInstanceOf(SyncRequestError);
  expect(error).toMatchObject({ permission: "load", status: 403, message: 'this session may download at most load: "lazy"' });
  const requests = server.urls.length;
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(server.urls.length).toBe(requests);
});

it('load: "all" with eviction is refused when the client is created', () => {
  expect(() => createDatabaseClient({ schema: issuesSchema, url, load: "all", eviction: { maxRows: 100 } })).toThrow(/load: "all" keeps every model whole/);
});
