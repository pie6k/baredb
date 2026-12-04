import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { schemaVersion } from "@clientdb/core";
import { createDatabaseClient } from "@clientdb/client";
import { createSchema, generateId, model, t } from "@clientdb/schema";
import { createSyncServer, defineModelRules, definePermissions, type SyncEngine } from "@clientdb/server";
import { describePg, freshEngine } from "./pg";

const user = model({ name: t.string() }, { load: "eager" });
const tag = model({ name: t.string() }, { load: "eager" });
const comment = model({ body: t.string() }, { load: "eager" });
/** The server's release: it added comments. */
const serverSchema = createSchema({ user, tag, comment });
/** The previous release: the same users and tags, no comments. */
const olderSchema = createSchema({ user: model({ name: t.string() }, { load: "eager" }), tag: model({ name: t.string() }, { load: "eager" }) });
/** A release whose tags differ from the server's. */
const otherTagSchema = createSchema({ user: model({ name: t.string() }, { load: "eager" }), tag: model({ name: t.string(), color: t.string().nullable() }, { load: "eager" }) });

const permissions = definePermissions(serverSchema, [
  defineModelRules(serverSchema, "user", { read: (row, { viewer }) => row.id.is(viewer.id) }),
  defineModelRules(serverSchema, "tag", { read: (_row, { authenticated }) => authenticated, create: { when: (_row, { authenticated }) => authenticated } }),
  defineModelRules(serverSchema, "comment", { read: (_row, { authenticated }) => authenticated }),
]);

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

describe("schemaVersion", () => {
  const identity = (schema: typeof olderSchema | typeof serverSchema | typeof otherTagSchema) => ({
    schemaHash: schema.hash,
    modelHashes: Object.fromEntries(Object.values(schema.meta).map((meta) => [meta.name, meta.hash])),
  });
  it("tells a server that only added models from one that changed a model the client uses", () => {
    expect(schemaVersion(identity(serverSchema), identity(serverSchema))).toBe("current");
    expect(schemaVersion(identity(olderSchema), identity(serverSchema))).toBe("updateAvailable");
    expect(schemaVersion(identity(otherTagSchema), identity(serverSchema))).toBe("reloadRequired");
    // A server that sends no per-model hashes can only be compared as a whole.
    expect(schemaVersion(identity(olderSchema), { schemaHash: serverSchema.hash })).toBe("reloadRequired");
  });
});

describePg("clients older than the server", () => {
  async function serve() {
    const env = await freshEngine(serverSchema, permissions);
    cleanups.push(env.close);
    const engine = env.engine as SyncEngine<typeof serverSchema>;
    const alice = generateId();
    await engine.systemWrite([
      { type: "create", model: "user", id: alice, data: { id: alice, name: "Alice" } },
      { type: "create", model: "tag", id: generateId(), data: { name: "Invoices" } },
      { type: "create", model: "comment", id: generateId(), data: { body: "Hello" } },
    ]);
    const sync = createSyncServer(engine, { session: () => ({ viewer: alice }), start: false });
    const server = createServer();
    sync.attach(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
    cleanups.push(() => sync.close());
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/sync`;
    const bodies: string[] = [];
    const fetchRecording: typeof fetch = async (input, init) => {
      const response = await fetch(input, init);
      bodies.push(await response.clone().text());
      return response;
    };
    return { engine, url, bodies, fetchRecording };
  }

  it("keeps syncing a client whose models are all unchanged, sends it no rows of models it doesn't know, and flags the update", async () => {
    const { engine, url, bodies, fetchRecording } = await serve();
    const db = createDatabaseClient({ schema: olderSchema, url, fetch: fetchRecording });
    cleanups.push(() => db.$close());
    await db.$ready();
    await db.$sync();
    expect(db.$version).toBe("updateAvailable");
    expect(db.$status).not.toBe("outdated");
    expect(db.tag.all.map((row) => row.name)).toEqual(["Invoices"]);
    // The new model's rows never reach it: not in the first download, not in pulls.
    await engine.systemWrite([{ type: "create", model: "comment", id: generateId(), data: { body: "Again" } }]);
    await engine.systemWrite([{ type: "create", model: "tag", id: generateId(), data: { name: "Receipts" } }]);
    await db.$sync();
    expect(db.tag.all.map((row) => row.name).sort()).toEqual(["Invoices", "Receipts"]);
    expect(bodies.join("\n")).not.toContain("Hello");
    expect(bodies.join("\n")).not.toContain("Again");
    // It can still write what it knows.
    db.tag.create({ name: "Mine" });
    await db.$sync();
    expect((await engine.pool.query(`SELECT count(*)::int AS count FROM m_tag WHERE name = 'Mine'`)).rows[0].count).toBe(1);
  });

  it("stops a client a changed model it uses, refuses its writes and asks for a reload once", async () => {
    const { url } = await serve();
    const asked: number[] = [];
    const db = createDatabaseClient({ schema: otherTagSchema, url, onReloadRequired: () => asked.push(Date.now()) });
    cleanups.push(() => db.$close());
    await db.$ready().catch(() => {});
    await db.$sync().catch(() => {});
    expect(db.$version).toBe("reloadRequired");
    expect(db.$status).toBe("outdated");
    expect(() => db.tag.create({ name: "Lost", color: null })).toThrow(/Schema mismatch/);
    await db.$sync().catch(() => {});
    expect(asked).toHaveLength(1);
  });

  it("asks with confirm by default, in a browser, and reloads when accepted", async () => {
    const { url } = await serve();
    const browser = globalThis as { confirm?: (message: string) => boolean; location?: { reload(): void } };
    const questions: string[] = [];
    let reloads = 0;
    browser.confirm = (message) => (questions.push(message), true);
    browser.location = { reload: () => void reloads++ };
    cleanups.push(() => {
      delete browser.confirm;
      delete browser.location;
    });
    const db = createDatabaseClient({ schema: otherTagSchema, url });
    cleanups.push(() => db.$close());
    await db.$ready().catch(() => {});
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(questions).toEqual(["This app was updated. Reload now to keep working?"]);
    expect(reloads).toBe(1);
  });

  it("reports current for a client on the same schema", async () => {
    const { url } = await serve();
    const db = createDatabaseClient({ schema: serverSchema, url });
    cleanups.push(() => db.$close());
    await db.$ready();
    expect(db.$version).toBe("current");
  });
});
