/**
 * The real clientdb server (protocol v3) for the Swift end-to-end tests: the issues fixture schema and
 * permissions on a fresh Postgres database, plus query rules for comments. The bearer token is the
 * viewer's user id, a session that may download everything (`load: "all"`); `reader:<id>` signs that user in
 * read-only; `staff:<id>` signs them in as staff: read-only, loading lazily, and allowed to force sync. Sessions claim the
 * seeded team as `currentTeam`, which issues are narrowed to; `away:<id>` claims another team (read-only).
 * Prints `READY <port>` once listening. Run from the repo root:
 *   CLIENTDB_TEST_PG=postgres://… node --import tsx swift/E2E/server.ts
 */
import { createServer } from "node:http";
import pg from "pg";
import { currentTeamClaim, issuesSchema, staffClaim } from "@clientdb/fixtures";
import { createEngine, createSyncServer, defineModelRules, definePermissions, requestToken, type Condition } from "@clientdb/server";
import { issueRules, teamMemberRules, teamRules, userRules } from "../../packages/server/test/issuesRules";

const PG_URL = process.env.CLIENTDB_TEST_PG;
if (!PG_URL) throw new Error("CLIENTDB_TEST_PG is required");

export const ids = {
  alice: "00000000-0000-7000-8000-00000000000a",
  bob: "00000000-0000-7000-8000-00000000000b",
  team: "00000000-0000-7000-8000-000000000001",
  otherTeam: "00000000-0000-7000-8000-000000000002",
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
const commentRules = defineModelRules(issuesSchema, "comment", {
  read: (comment, $) => $.canRead(comment.issue),
  create: { when: (comment, $) => $.canRead(comment.issue) },
  delete: { when: (comment, $) => $.canRead(comment.issue) },
  query: { fields: { body: ["is", "contains", "startsWith"], issueId: ["is"] }, maxLimit: 50 },
});
const sharedIssueRead = issueRules.permissions.read as unknown as (issue: unknown, $: unknown) => Condition;
/** The shared issue rules, narrowed to the team the session claims. */
const currentTeamIssueRules = defineModelRules(issuesSchema, "issue", {
  ...(issueRules.permissions as object),
  read: (issue, $) => $.and(sharedIssueRead(issue, $), issue.teamId.is($.claim(currentTeamClaim))),
});
const permissions = definePermissions(issuesSchema, [userRules, teamRules, teamMemberRules, currentTeamIssueRules, commentRules]);
const engine = createEngine({ schema: issuesSchema, permissions, database: pool });
await engine.migrate();
await engine.start();

const tenant = "swift-e2e";
const issue = (id: string, extra: Record<string, unknown> = {}) => ({ id, teamId: ids.team, title: id, hidden: false, assigneeId: null, updatedAt: 1, archivedAt: null, archivedBy: null, ...extra });
await engine.systemWrite([
  { type: "create", model: "user", id: ids.alice, data: { id: ids.alice, name: "Alice" } },
  { type: "create", model: "user", id: ids.bob, data: { id: ids.bob, name: "Bob" } },
  { type: "create", model: "team", id: ids.team, data: { id: ids.team, name: "Core" } },
  { type: "create", model: "teamMember", id: "m-alice", data: { id: "m-alice", userId: ids.alice, teamId: ids.team, role: "admin" } },
  { type: "create", model: "teamMember", id: "m-bob", data: { id: "m-bob", userId: ids.bob, teamId: ids.team, role: "member" } },
  { type: "create", model: "issue", id: ids.issue1, data: issue(ids.issue1, { title: "Seeded" }) },
  { type: "create", model: "issue", id: ids.hidden, data: issue(ids.hidden, { title: "Admins only", hidden: true }) },
  { type: "create", model: "comment", id: "c1", data: { id: "c1", issueId: ids.issue1, body: "first comment" } },
  ...["apple", "apricot", "avocado", "banana"].map((body) => ({ type: "create" as const, model: "comment", id: `fruit-${body}`, data: { id: `fruit-${body}`, issueId: ids.issue1, body } })),
], { tenant });
await engine.idle();

const sync = createSyncServer(engine, {
  session: (request) => {
    const token = requestToken(request) ?? "";
    const [role, id] = token.includes(":") ? token.split(":") : ["user", token];
    const viewer = id ?? "";
    if (viewer !== ids.alice && viewer !== ids.bob) return null;
    const staff = role === "staff";
    const currentTeam = role === "away" ? ids.otherTeam : ids.team;
    return { viewer, tenant, readOnly: role !== "user", load: staff ? "lazy" : "all", forceSync: staff, claims: [staffClaim(staff), currentTeamClaim(currentTeam)] };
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
