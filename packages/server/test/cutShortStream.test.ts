import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, expect, it } from "vitest";
import { createDatabaseClient } from "@clientdb/client";
import { issuesSchema } from "@clientdb/fixtures";
import { generateId } from "@clientdb/schema";
import { createSyncServer } from "@clientdb/server";
import { issuesPermissions } from "./issuesPermissions";
import { describePg, freshEngine } from "./pg";

/** A response stream that ends early (a dropped connection, a proxy cutting it) isn't taken as everything there is. */

const ids = { alice: generateId(), team: generateId(), issue: generateId() };
const tenant = "cut";

/** The response with its last line (`end`) dropped, as a connection closing early would leave it. */
async function cutShort(response: Response): Promise<Response> {
  const lines = (await response.text()).split("\n").filter(Boolean);
  expect(JSON.parse(lines.at(-1)!)).toMatchObject({ type: "end" });
  return new Response(lines.slice(0, -1).join("\n") + "\n", { status: response.status, headers: response.headers });
}

describePg("streams cut short", () => {
  const cleanups: (() => Promise<void> | void)[] = [];
  afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  });

  async function boot() {
    const env = await freshEngine(issuesSchema, issuesPermissions);
    cleanups.push(env.close);
    await env.engine.systemWrite(
      [
        { type: "create", model: "user", id: ids.alice, data: { id: ids.alice, name: "Alice" } },
        { type: "create", model: "team", id: ids.team, data: { id: ids.team, name: "T" } },
        { type: "create", model: "teamMember", id: generateId(), data: { id: generateId(), userId: ids.alice, teamId: ids.team, role: "admin" } },
        { type: "create", model: "issue", id: ids.issue, data: { id: ids.issue, teamId: ids.team, title: "One", hidden: false, assigneeId: null, updatedAt: 1, archivedAt: null, archivedBy: null } },
      ],
      { tenant },
    );
    await env.engine.idle();
    const sync = createSyncServer(env.engine, { start: false, session: () => ({ viewer: ids.alice, tenant }) });
    const server: Server = createServer();
    sync.attach(server);
    await new Promise<void>((resolve) => server.listen(0, resolve));
    cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
    cleanups.push(() => sync.close());
    return { env, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/sync` };
  }

  it("a bootstrap without its end is retried, and the client is ready only once one ends", async () => {
    const { url } = await boot();
    const paths: string[] = [];
    let cut = 1;
    const db = createDatabaseClient({
      schema: issuesSchema,
      url,
      live: false,
      syncOnFocus: false,
      syncIntervalMs: false,
      focusTarget: new EventTarget(),
      reconnect: { minDelayMs: 10, maxDelayMs: 20 },
      onError: () => {},
      fetch: async (input, init) => {
        const response = await fetch(input, init);
        const { pathname } = new URL(input instanceof Request ? input.url : String(input));
        paths.push(pathname);
        if (pathname.endsWith("/bootstrap") && cut > 0) {
          cut--;
          return cutShort(response);
        }
        return response;
      },
    });
    await db.$ready();
    expect(paths.filter((path) => path.endsWith("/bootstrap"))).toHaveLength(2);
    expect(db.$lastSyncId).not.toBeNull();
    expect(db.issue.count).toBe(1);
    await db.$close();
  });

  it("a pull without its end fails, and the next one carries on", async () => {
    const { env, url } = await boot();
    let cut = 0;
    const errors: unknown[] = [];
    const db = createDatabaseClient({
      schema: issuesSchema,
      url,
      live: false,
      syncOnFocus: false,
      syncIntervalMs: false,
      focusTarget: new EventTarget(),
      reconnect: { minDelayMs: 10, maxDelayMs: 20 },
      onError: (error) => errors.push(error),
      fetch: async (input, init) => {
        const response = await fetch(input, init);
        const { pathname } = new URL(input instanceof Request ? input.url : String(input));
        if (pathname.endsWith("/pull") && cut > 0) {
          cut--;
          return cutShort(response);
        }
        return response;
      },
    });
    await db.$ready();
    const before = db.$lastSyncId;
    const second = generateId();
    await env.engine.systemWrite(
      [{ type: "create", model: "issue", id: second, data: { id: second, teamId: ids.team, title: "Two", hidden: false, assigneeId: null, updatedAt: 2, archivedAt: null, archivedBy: null } }],
      { tenant },
    );
    await env.engine.idle();
    cut = 1;
    await expect(db.$sync()).rejects.toThrow(/ended before the server finished/);
    expect(db.$lastSyncId).toBe(before);
    await db.$sync();
    expect(db.issue.get(second)?.title).toBe("Two");
    await db.$close();
  });
});
