// The page of indexedDbReload.browser.test.ts: a real client with IndexedDB and tabs sharing one connection.
import { createDatabaseClient, indexedDb } from "@clientdb/client";
import { issuesSchema } from "@clientdb/fixtures";

const db = createDatabaseClient({
  schema: issuesSchema,
  url: "/api/sync",
  storage: indexedDb({ name: "reload-test" }),
  live: false,
  syncIntervalMs: 15_000,
  reconnect: { minDelayMs: 50, maxDelayMs: 500 },
});

const state = { ready: false, error: null as string | null };
db.$ready().then(
  () => (state.ready = true),
  (error: Error) => (state.error = error.message),
);

Object.assign(window, {
  state,
  role: () => db.$role,
  syncStatus: () => db.$status,
  issues: () => db.issue.count,
  teams: () => db.team.count,
});
