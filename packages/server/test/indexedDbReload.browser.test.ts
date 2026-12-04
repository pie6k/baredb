import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { issuesSchema } from "@clientdb/fixtures";
import { generateId } from "@clientdb/schema";
import { createSyncServer, type SyncEngine } from "@clientdb/server";
import { issuesPermissions } from "./issuesPermissions";
import { describePg, freshEngine } from "./pg";

/**
 * In a real browser: a tab whose IndexedDB was deleted (DevTools, "clear site data") loads again when reloaded, also
 * while another tab leads the connection from the background, where browsers throttle or freeze it.
 */

const DATABASE = "reload-test";
/** Generous for a page on localhost, far short of a background tab's next timer (about a minute in Chrome). */
const READY_WITHIN_MS = 8_000;

const ids = { alice: generateId(), team: generateId() };
const tenant = "browser";

async function seed(engine: SyncEngine) {
  await engine.systemWrite(
    [
      { type: "create", model: "user", id: ids.alice, data: { id: ids.alice, name: "Alice" } },
      { type: "create", model: "team", id: ids.team, data: { id: ids.team, name: "T" } },
      { type: "create", model: "teamMember", id: generateId(), data: { id: generateId(), userId: ids.alice, teamId: ids.team, role: "admin" } },
      ...[1, 2, 3].map((n) => {
        const id = generateId();
        return { type: "create" as const, model: "issue", id, data: { id, teamId: ids.team, title: `Issue ${n}`, hidden: false, assigneeId: null, updatedAt: n, archivedAt: null, archivedBy: null } };
      }),
    ],
    { tenant },
  );
  await engine.idle();
}

describePg("IndexedDB deleted, then reload (Chromium)", () => {
  const cleanups: (() => Promise<void> | void)[] = [];
  let browser: Browser;
  let script: string;

  beforeAll(async () => {
    const bundled = await build({
      entryPoints: [fileURLToPath(new URL("./browser/indexedDbApp.ts", import.meta.url))],
      bundle: true,
      format: "esm",
      platform: "browser",
      write: false,
      logLevel: "silent",
    });
    script = bundled.outputFiles[0]!.text;
    browser = await chromium.launch();
  });
  afterAll(async () => {
    await browser?.close();
  });
  afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  });

  async function boot() {
    const env = await freshEngine(issuesSchema, issuesPermissions);
    cleanups.push(env.close);
    await seed(env.engine);
    const sync = createSyncServer(env.engine, { start: false, session: () => ({ viewer: ids.alice, tenant }) });
    const server: Server = createServer((req, res) =>
      sync.middleware(req, res, () => {
        if (req.url === "/") res.writeHead(200, { "content-type": "text/html" }).end('<!doctype html><script type="module" src="/app.js"></script>');
        else if (req.url === "/app.js") res.writeHead(200, { "content-type": "text/javascript" }).end(script);
        else res.writeHead(404).end();
      }),
    );
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
    cleanups.push(() => sync.close());
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const context = await browser.newContext();
    cleanups.push(() => context.close());
    return { origin, context };
  }

  async function ready(page: Page) {
    await page.waitForFunction(() => (window as unknown as { state: { ready: boolean } }).state.ready, undefined, { timeout: READY_WITHIN_MS });
    return page.evaluate(() => ({
      issues: (window as unknown as { issues(): number }).issues(),
      role: (window as unknown as { role(): string }).role(),
      status: (window as unknown as { syncStatus(): string }).syncStatus(),
    }));
  }

  async function deleteDatabase(context: BrowserContext, page: Page, origin: string) {
    const cdp = await context.newCDPSession(page);
    await cdp.send("IndexedDB.deleteDatabase", { securityOrigin: origin, databaseName: DATABASE });
  }

  it("a single tab downloads again and is ready", async () => {
    const { origin, context } = await boot();
    const page = await context.newPage();
    await page.goto(origin);
    expect(await ready(page)).toMatchObject({ issues: 3 });

    await deleteDatabase(context, page, origin);
    for (let reload = 0; reload < 2; reload++) {
      await page.reload();
      expect(await ready(page)).toMatchObject({ issues: 3 });
    }
  });

  it("a tab is ready on its own download while a frozen background tab leads", async () => {
    const { origin, context } = await boot();
    const leader = await context.newPage();
    await leader.goto(origin);
    expect(await ready(leader)).toMatchObject({ issues: 3, role: "leader" });
    const page = await context.newPage();
    await page.goto(origin);
    expect(await ready(page)).toMatchObject({ issues: 3, role: "follower" });

    // A background tab: throttled to about one timer a minute in Chrome; frozen is the worst case of that.
    const leaderCdp = await context.newCDPSession(leader);
    await leaderCdp.send("Page.setWebLifecycleState", { state: "frozen" });

    await deleteDatabase(context, page, origin);
    for (let reload = 0; reload < 2; reload++) {
      await page.reload();
      const reloaded = await ready(page);
      expect(reloaded).toMatchObject({ issues: 3, role: "follower" });
      expect(reloaded.status).not.toBe("bootstrapping");
    }

    // Back in the foreground, the leader carries on, and so does the other tab.
    await leaderCdp.send("Page.setWebLifecycleState", { state: "active" });
    await page.reload();
    expect(await ready(page)).toMatchObject({ issues: 3 });
  });
});
