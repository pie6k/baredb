/**
 * The real clientdb server (protocol v2) for the Swift end-to-end tests: the issues fixture schema and
 * permissions on a fresh Postgres database. The bearer token (or `?token=`) is the viewer's user id.
 * Prints `READY <port>` once listening. Run from the repo root:
 *   CLIENTDB_TEST_PG=postgres://… node --import tsx swift/E2E/server.ts
 */
import { createServer } from "node:http";
import pg from "pg";
import { issuesSchema } from "@clientdb/fixtures";
import { createEngine, createSyncServer, requestToken } from "@clientdb/server";
import { issuesPermissions } from "../../packages/server/test/issuesPermissions";

const PG_URL = process.env.CLIENTDB_TEST_PG;
if (!PG_URL) throw new Error("CLIENTDB_TEST_PG is required");

export const ids = {
  alice: "00000000-0000-7000-8000-00000000000a",
  bob: "00000000-0000-7000-8000-00000000000b",
  team: "00000000-0000-7000-8000-000000000001",
  issue1: "00000000-0000-7000-8000-000000000101",
  hidden: "00000000-0000-7000-8000-000000000102",
};

const name = `clientdb_swift_e2e_${Math.random().toString(36).slice(2, 10)}`;
const admin = new pg.Client({ connectionString: PG_URL });
await admin.connect();
await admin.query(`CREATE DATABASE ${name}`);
await admin.end();
const url = new URL(PG_URL);
url.pathname = `/${name}`;
const pool = new pg.Pool({ connectionString: url.toString(), max: 8 });
const engine = createEngine({ schema: issuesSchema, permissions: issuesPermissions, pool });
await engine.install();
await engine.start();

const tenant = "swift-e2e";
const issue = (id: string, extra: Record<string, unknown> = {}) => ({ id, teamId: ids.team, title: id, hidden: false, assigneeId: null, updatedAt: 1, archivedAt: null, archivedBy: null, ...extra });
await engine.systemWrite(tenant, [
  { op: "create", model: "user", id: ids.alice, data: { id: ids.alice, name: "Alice" } },
  { op: "create", model: "user", id: ids.bob, data: { id: ids.bob, name: "Bob" } },
  { op: "create", model: "team", id: ids.team, data: { id: ids.team, name: "Core" } },
  { op: "create", model: "teamMember", id: "m-alice", data: { id: "m-alice", userId: ids.alice, teamId: ids.team, role: "admin" } },
  { op: "create", model: "teamMember", id: "m-bob", data: { id: "m-bob", userId: ids.bob, teamId: ids.team, role: "member" } },
  { op: "create", model: "issue", id: ids.issue1, data: issue(ids.issue1, { title: "Seeded" }) },
  { op: "create", model: "issue", id: ids.hidden, data: issue(ids.hidden, { title: "Admins only", hidden: true }) },
  { op: "create", model: "comment", id: "c1", data: { id: "c1", issueId: ids.issue1, body: "first comment" } },
]);
await engine.idle();

const sync = createSyncServer(engine, {
  authenticate: (request) => {
    const token = requestToken(request);
    return token === ids.alice || token === ids.bob ? { tenantId: tenant, viewerId: token } : null;
  },
});
const server = createServer();
sync.attach(server);
server.listen(Number(process.env.PORT ?? 0), "127.0.0.1", () => {
  const address = server.address();
  console.log(`READY ${typeof address === "object" && address ? address.port : 0}`);
});

async function shutdown() {
  sync.close();
  server.close();
  await engine.stop();
  await pool.end();
  const cleanup = new pg.Client({ connectionString: PG_URL });
  await cleanup.connect();
  await cleanup.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
  await cleanup.end();
  process.exit(0);
}
process.on("SIGTERM", () => void shutdown());
process.on("SIGINT", () => void shutdown());
