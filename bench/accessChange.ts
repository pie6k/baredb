import { performance } from "node:perf_hooks";
import pg from "pg";
import { issuesSchema } from "@clientdb/fixtures";
import { generateId } from "@clientdb/schema";
import { connectClient, createEngine, createSession, defineModelRules, definePermissions, defineRule } from "@clientdb/server";

/**
 * Access changes end to end on the issues example (as in bench/server.ts): promote a member to admin until every
 * hidden issue is on their client, demote until they are gone, hide one issue until it leaves. Medians of RUNS.
 * Requires CLIENTDB_TEST_PG.
 */
const PG_URL = process.env.CLIENTDB_TEST_PG;
if (!PG_URL) throw new Error("Set CLIENTDB_TEST_PG");
const VISIBLE = Number(process.env.VISIBLE ?? 20_000);
const HIDDEN = Number(process.env.HIDDEN ?? 5_000);
const RUNS = Number(process.env.RUNS ?? 5);

const isMember = defineRule(issuesSchema, "team", (team, $) => team.members.some((m) => m.userId.is($.viewer.id)), { name: "team.member" });
const isAdmin = defineRule(issuesSchema, "team", (team, $) => team.members.some((m) => $.and(m.userId.is($.viewer.id), m.role.is("admin"))), { name: "team.admin" });

const permissions = definePermissions(issuesSchema, [
  defineModelRules(issuesSchema, "user", { read: (u, $) => $.or(u.id.is($.viewer.id), u.memberships.some((m) => isMember(m.team))) }),
  defineModelRules(issuesSchema, "team", { read: (t) => isMember(t) }),
  defineModelRules(issuesSchema, "teamMember", { read: (m) => isMember(m.team), update: { when: (m) => isAdmin(m.team), fields: ["role"] } }),
  defineModelRules(issuesSchema, "issue", {
    read: (i, $) => $.anyOf({ visible: [$.not(i.hidden), isMember(i.team)], hidden: [i.hidden, isAdmin(i.team)] }),
    update: [
      { when: (i) => isMember(i.team), fields: ["title"] },
      { when: (i) => isAdmin(i.team), fields: ["hidden"] },
    ],
  }),
  defineModelRules(issuesSchema, "comment", { read: (c, $) => $.canRead(c.issue) }),
]);

const median = (values: number[]) => +[...values].sort((a, b) => a - b)[Math.floor(values.length / 2)]!.toFixed(1);
const until = async (done: () => boolean) => {
  while (!done()) await new Promise((resolve) => setImmediate(resolve));
};

async function main() {
  const name = `clientdb_bench_access_${Date.now()}`;
  const admin = new pg.Client({ connectionString: PG_URL });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${name}`);
  const url = new URL(PG_URL!);
  url.pathname = `/${name}`;
  const pool = new pg.Pool({ connectionString: url.toString(), max: 20 });
  const engine = createEngine({ schema: issuesSchema, permissions, database: pool });
  await engine.migrate();
  await engine.start();
  const tenant = "bench";
  const [alice, bob, team, bobMembership] = [generateId(), generateId(), generateId(), generateId()];
  try {
    await engine.systemWrite(
      [
        { type: "create", model: "user", id: alice, data: { id: alice, name: "Alice" } },
        { type: "create", model: "user", id: bob, data: { id: bob, name: "Bob" } },
        { type: "create", model: "team", id: team, data: { id: team, name: "T" } },
        { type: "create", model: "teamMember", id: generateId(), data: { id: generateId(), userId: alice, teamId: team, role: "admin" } },
        { type: "create", model: "teamMember", id: bobMembership, data: { id: bobMembership, userId: bob, teamId: team, role: "member" } },
      ],
      { tenant },
    );
    const issueIds: string[] = [];
    const total = VISIBLE + HIDDEN;
    for (let start = 0; start < total; start += 500) {
      const operations = [];
      for (let i = start; i < Math.min(total, start + 500); i++) {
        const id = generateId();
        issueIds.push(id);
        operations.push({ type: "create" as const, model: "issue", id, data: { id, teamId: team, title: `Issue ${i}`, hidden: i >= VISIBLE, assigneeId: null, updatedAt: i, archivedAt: null, archivedBy: null } });
      }
      await engine.systemWrite(operations, { tenant });
    }
    await engine.idle();
    const bobClient = await connectClient(engine, { schema: issuesSchema, tenant, viewer: bob });
    const session = createSession(alice, { tenant });
    const write = async (model: string, id: string, data: Record<string, unknown>) => {
      const result = await engine.mutate({ session, clientId: null }, { clientId: "bench", clientTransactionId: generateId(), operations: [{ type: "update", model, id, data }] });
      if (!result.ok) throw new Error(result.rejection.message);
    };
    const promote: number[] = [];
    const demote: number[] = [];
    const hide: number[] = [];
    for (let run = 0; run < RUNS; run++) {
      let t0 = performance.now();
      await write("teamMember", bobMembership, { role: "admin" });
      await until(() => bobClient.db.issue.count === total);
      promote.push(performance.now() - t0);
      t0 = performance.now();
      await write("teamMember", bobMembership, { role: "member" });
      await until(() => bobClient.db.issue.count === VISIBLE);
      demote.push(performance.now() - t0);
      const target = issueIds[run]!;
      t0 = performance.now();
      await write("issue", target, { hidden: true });
      await until(() => !bobClient.db.issue.get(target));
      hide.push(performance.now() - t0);
      await write("issue", target, { hidden: false });
      await until(() => !!bobClient.db.issue.get(target));
    }
    console.log(JSON.stringify({ visible: VISIBLE, hidden: HIDDEN, runs: RUNS, promoteMs: median(promote), demoteMs: median(demote), hideToMoveOutMs: median(hide) }));
    bobClient.disconnect();
  } finally {
    await engine.stop();
    await pool.end();
    await admin.query(`DROP DATABASE IF EXISTS ${name}`);
    await admin.end();
  }
}

await main();
