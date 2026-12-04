import { afterEach, expect, it, vi } from "vitest";
import { issuesSchema } from "@clientdb/fixtures";
import { createFetchHandler } from "@clientdb/server";
import { clientHeaders } from "@clientdb/core";
import { issuesPermissions } from "./issuesPermissions";
import { describePg, freshEngine } from "./pg";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.restoreAllMocks();
});

describePg("createFetchHandler onError", () => {
  it("reports requests that failed on the server's side and streams that failed mid-way, with the request, and not refusals", async () => {
    const env = await freshEngine(issuesSchema, issuesPermissions);
    cleanups.push(env.close);
    const reported: { message: string; path: string; method: string }[] = [];
    const handler = createFetchHandler(env.engine, {
      session: () => ({ viewer: "alice" }),
      onError: (error, request) => reported.push({ message: (error as Error).message, path: new URL(request.url).pathname, method: request.method }),
    });
    const post = (path: string, body: unknown) => handler(new Request(`http://app.test/api/sync/${path}`, { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json", ...clientHeaders({ schema: env.engine.schema.id, clientId: "test-client" }) } }));
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});

    // An invalid request is the client's problem: answered 400, not reported.
    expect((await post("partial", { loads: "nope" })).status).toBe(400);
    expect(reported).toEqual([]);

    // An unexpected failure: 500, reported once with the request.
    vi.spyOn(env.engine, "partialMany").mockRejectedValueOnce(new Error("disk on fire"));
    const failed = await post("partial", { loads: [{ model: "issue", field: null, key: null }] });
    expect(failed.status).toBe(500);
    expect(await failed.json()).toEqual({ type: "error", code: "Internal", message: "disk on fire" });
    expect(reported).toEqual([{ message: "disk on fire", path: "/api/sync/partial", method: "POST" }]);

    // A pull whose stream fails after it started.
    vi.spyOn(env.engine, "pull").mockReturnValueOnce({
      async *[Symbol.asyncIterator]() {
        yield { type: "meta" };
        throw new Error("stream broke");
      },
    } as never);
    const pulled = await post("pull", { sinceSyncId: "0", knownTokens: [] });
    await expect(pulled.text()).rejects.toThrow();
    expect(reported.at(-1)).toEqual({ message: "stream broke", path: "/api/sync/pull", method: "POST" });
    expect(logged).not.toHaveBeenCalled();
  });

  it("logs with console.error without onError", async () => {
    const env = await freshEngine(issuesSchema, issuesPermissions);
    cleanups.push(env.close);
    const handler = createFetchHandler(env.engine, { session: () => ({ viewer: "alice" }) });
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(env.engine, "partialMany").mockRejectedValueOnce(new Error("disk on fire"));
    const response = await handler(new Request("http://app.test/api/sync/partial", { method: "POST", body: JSON.stringify({ loads: [{ model: "issue", field: null, key: null }] }), headers: { "content-type": "application/json", ...clientHeaders({ schema: env.engine.schema.id, clientId: "test-client" }) } }));
    expect(response.status).toBe(500);
    expect(logged).toHaveBeenCalledWith("clientdb: request failed", expect.objectContaining({ message: "disk on fire" }));
  });
});
