import { createServer, type Server } from "node:http";
import { clientHeaders } from "@clientdb/core";
import type { AddressInfo } from "node:net";
import { afterEach, expect, it } from "vitest";
import { createDatabaseClient, SchemaOutdatedError } from "@clientdb/client";
import { issuesSchema } from "@clientdb/fixtures";
import { createSchema, generateId, model, t } from "@clientdb/schema";
import { createSession, createSyncServer, MemorySnapshotStore, requestToken, type SyncEngine } from "@clientdb/server";
import { issuesPermissions } from "./issuesPermissions";
import { describePg, freshEngine } from "./pg";

const ids = { alice: generateId(), bob: generateId(), team: generateId(), mBob: generateId(), i1: generateId(), i2: generateId() };

async function seed(engine: SyncEngine, tenant: string) {
  await engine.systemWrite([
    { type: "create", model: "user", id: ids.alice, data: { id: ids.alice, name: "Alice" } },
    { type: "create", model: "user", id: ids.bob, data: { id: ids.bob, name: "Bob" } },
    { type: "create", model: "team", id: ids.team, data: { id: ids.team, name: "T" } },
    { type: "create", model: "teamMember", id: generateId(), data: { id: generateId(), userId: ids.alice, teamId: ids.team, role: "admin" } },
    { type: "create", model: "teamMember", id: ids.mBob, data: { id: ids.mBob, userId: ids.bob, teamId: ids.team, role: "member" } },
    { type: "create", model: "issue", id: ids.i1, data: { id: ids.i1, teamId: ids.team, title: "Visible", hidden: false, assigneeId: null, updatedAt: 1, archivedAt: null, archivedBy: null } },
    { type: "create", model: "issue", id: ids.i2, data: { id: ids.i2, teamId: ids.team, title: "Hidden", hidden: true, assigneeId: null, updatedAt: 2, archivedAt: null, archivedBy: null } },
  ], { tenant });
  await engine.idle();
}

const until = async (predicate: () => boolean, timeoutMs = 5000) => {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error("timed out waiting for condition");
    await new Promise((r) => setTimeout(r, 5));
  }
};

describePg("HTTP + WebSocket transport", () => {
  const cleanups: (() => Promise<void> | void)[] = [];
  afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  });

  async function boot(options: { snapshotStore?: MemorySnapshotStore } = {}) {
    const env = await freshEngine(issuesSchema, issuesPermissions, { snapshotStore: options.snapshotStore });
    cleanups.push(env.close);
    const tenant = "http";
    await seed(env.engine, tenant);
    // Test auth: token = viewer id ("anon" for anonymous). Real deployments verify a signed token here.
    const sync = createSyncServer(env.engine, {
      anonymous: true,
      session: (request) => {
        const token = requestToken(request);
        return { viewer: !token || token === "anon" ? null : token, tenant };
      },
    });
    const server: Server = createServer();
    sync.attach(server);
    await new Promise<void>((resolve) => server.listen(0, resolve));
    cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
    cleanups.push(() => sync.close());
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/sync`;
    const client = (viewerId: string | null, schemaOverride = issuesSchema) => {
      const c = createDatabaseClient({ schema: schemaOverride, url, live: true, token: () => viewerId ?? "anon", reconnect: { minDelayMs: 20, maxDelayMs: 100 } });
      cleanups.push(() => c.$close());
      return c;
    };
    return { engine: env.engine, url, client };
  }

  it("streams the bootstrap, then stays live", async () => {
    const { client, engine } = await boot();
    const alice = client(ids.alice);
    const bob = client(ids.bob);
    await alice.$ready();
    await Promise.all([alice.$ready(), bob.$ready()]);
    expect(alice.issue.count).toBe(2);
    expect(alice.$viewerId).toBe(ids.alice);
    expect((alice.$viewer as { name?: string } | null)?.name).toBe("Alice");
    expect(bob.issue.all.map((i) => i.title)).toEqual(["Visible"]);
    expect(bob.$status).toBe("online");

    await alice.issue.get(ids.i1)!.update({ title: "Live" }).confirmed;
    await until(() => bob.issue.get(ids.i1)?.title === "Live");

    await alice.teamMember.get(ids.mBob)!.update({ role: "admin" }).confirmed;
    await until(() => bob.issue.count === 2);
    await engine.idle();
  });

  it("returns rejections over the socket and loads lazy models over HTTP", async () => {
    const { client } = await boot();
    const alice = client(ids.alice);
    const bob = client(ids.bob);
    await Promise.all([alice.$ready(), bob.$ready()]);
    await expect(bob.issue.get(ids.i1)!.update({ hidden: true }).confirmed).rejects.toMatchObject({ rejection: { code: "Forbidden" } });
    alice.comment.create({ issueId: ids.i1, body: "hello" });
    await until(() => alice.$pendingCount === 0);
    const issue = bob.issue.get(ids.i1)!;
    await issue.comments.preload();
    expect(issue.comments.all.map((c) => c.body)).toEqual(["hello"]);
  });

  it("works offline, catches up and resends unconfirmed transactions exactly once", async () => {
    const { client, engine } = await boot();
    const alice = client(ids.alice);
    const bob = client(ids.bob);
    await Promise.all([alice.$ready(), bob.$ready()]);
    bob.$goOffline();
    await until(() => bob.$status === "offline");
    await alice.issue.get(ids.i1)!.update({ title: "While Bob was offline" }).confirmed;
    const created = bob.issue.create({ teamId: ids.team, title: "Created offline" });
    expect(bob.$pendingCount).toBe(1);
    bob.$reconnectNow();
    await until(() => bob.$pendingCount === 0 && bob.issue.get(ids.i1)?.title === "While Bob was offline");
    await until(() => alice.issue.get(created.id) !== undefined);

    // Resend after a drop between send and confirmation must not apply twice.
    const twice = bob.issue.create({ teamId: ids.team, title: "Sent twice" });
    bob.$reconnectNow();
    await until(() => bob.$pendingCount === 0);
    await engine.idle();
    const rows = await engine.pool.query(`SELECT count(*)::int AS n FROM m_issue WHERE title = 'Sent twice'`);
    expect(rows.rows[0].n).toBe(1);
    expect(alice.issue.get(twice.id)?.title).toBe("Sent twice");

    // Engine-level: the same (clientId, clientTransactionId) applied twice is a confirmed no-op.
    const tx = { clientId: "dup-client", clientTransactionId: generateId(), operations: [{ type: "update" as const, model: "issue", id: ids.i1, data: { title: "once" } }] };
    const first = await engine.mutate({ session: createSession(ids.alice, { tenant: "http" }), clientId: "dup-client" }, tx);
    const second = await engine.mutate({ session: createSession(ids.alice, { tenant: "http" }), clientId: "dup-client" }, tx);
    expect(first).toEqual({ ok: true });
    expect(second).toEqual({ ok: true, duplicate: true });
  });

  it("serves anonymous sessions read-only and refuses outdated schemas", async () => {
    const { url, client } = await boot();
    const anonymous = await fetch(`${url}/bootstrap`, { headers: { ...clientHeaders({ schema: issuesSchema.id, clientId: "test-client" }) } });
    expect(anonymous.status).toBe(200);
    expect(JSON.parse((await anonymous.text()).split("\n")[0]!)).toMatchObject({ type: "meta", viewer: null });
    const otherSchema = createSchema({ user: model({ name: t.string(), extra: t.string() }) });
    const outdated = client(ids.alice, otherSchema as never);
    await expect(outdated.$ready()).rejects.toBeInstanceOf(SchemaOutdatedError);
    expect(outdated.$status).toBe("outdated");
    const anon = client(null);
    await anon.$ready();
    expect(anon.$viewerId).toBeNull();
    expect(anon.issue.count).toBe(0);
    expect(() => anon.issue.create({ teamId: ids.team, title: "x" })).toThrow(/read-only/);
  });

  it("serves bootstraps from the snapshot cache until a change names the chunk's token", async () => {
    const store = new MemorySnapshotStore();
    const { client, engine } = await boot({ snapshotStore: store });
    const first = client(ids.bob);
    await first.$ready();
    const missesAfterFirst = engine.stats.snapshotMisses;
    expect(missesAfterFirst).toBeGreaterThan(0);
    const second = client(ids.bob);
    await second.$ready();
    expect(engine.stats.snapshotMisses).toBe(missesAfterFirst);
    expect(engine.stats.snapshotHits).toBeGreaterThan(0);
    expect(second.issue.all.map((i) => i.title)).toEqual(["Visible"]);

    const alice = client(ids.alice);
    await alice.$ready();
    await alice.issue.get(ids.i1)!.update({ title: "Changed" }).confirmed;
    await engine.idle();
    const third = client(ids.bob);
    await third.$ready();
    expect(engine.stats.snapshotMisses).toBeGreaterThan(missesAfterFirst);
    expect(third.issue.get(ids.i1)?.title).toBe("Changed");
    expect(third.issue.get(ids.i2)).toBeUndefined();
  });
});
