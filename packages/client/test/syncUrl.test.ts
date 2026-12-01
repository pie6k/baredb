// @vitest-environment jsdom
import { afterEach, expect, it } from "vitest";
import { createSyncClient } from "@clientdb/client";
import { PROTOCOL_VERSION, type StreamMessage } from "@clientdb/core";
import { issuesSchema } from "@clientdb/fixtures";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0)) await c();
});

/** A server that answers every bootstrap with an empty dataset and records the requested URLs. */
function fakeServer() {
  const urls: string[] = [];
  const fetch: typeof globalThis.fetch = async (input) => {
    urls.push(String(input));
    const lines: StreamMessage[] = [
      { t: "meta", protocol: PROTOCOL_VERSION, syncId: "1", groups: [], schemaHash: issuesSchema.hash },
      { t: "end", syncId: "1" },
    ];
    return new Response(lines.map((l) => `${JSON.stringify(l)}\n`).join(""), { headers: { "content-type": "application/x-ndjson" } });
  };
  return { urls, fetch };
}

const start = (options: { url?: string; fetch: typeof globalThis.fetch }) => {
  const client = createSyncClient({ schema: issuesSchema, viewerId: "alice", realtime: false, focusTarget: new EventTarget(), ...options });
  cleanups.push(() => client.close());
  return client;
};

it("resolves a relative url against the page location", async () => {
  const server = fakeServer();
  const client = start({ url: "/api/sync", fetch: server.fetch });
  await client.ready();
  expect(server.urls[0]).toBe(`${location.origin}/api/sync/bootstrap`);
  expect(client.status).toBe("online");
});

it("defaults the url to /api/sync", async () => {
  const server = fakeServer();
  const client = start({ fetch: server.fetch });
  await client.ready();
  expect(server.urls[0]).toBe(`${location.origin}/api/sync/bootstrap`);
});

it("keeps absolute urls and strips a trailing slash", async () => {
  const server = fakeServer();
  await start({ url: "https://sync.example.com/v1/", fetch: server.fetch }).ready();
  expect(server.urls[0]).toBe("https://sync.example.com/v1/bootstrap");
});

it("explains a relative url without a page location", () => {
  const original = Object.getOwnPropertyDescriptor(globalThis, "location");
  Object.defineProperty(globalThis, "location", { value: undefined, configurable: true });
  try {
    expect(() => createSyncClient({ schema: issuesSchema, viewerId: "alice", url: "/api/sync", realtime: false, fetch: fakeServer().fetch })).toThrow(/relative.*absolute URL/);
  } finally {
    if (original) Object.defineProperty(globalThis, "location", original);
  }
});
