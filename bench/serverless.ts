import { performance } from "node:perf_hooks";
import pg from "pg";
import { issuesSchema } from "@clientdb/fixtures";
import { generateId } from "@clientdb/schema";
import { clientHeaders } from "@clientdb/core";
import { createEngine, createFetchHandler, createSession, defineModelRules, definePermissions, defineRule } from "@clientdb/server";

/**
 * Socket-free (serverless) mode as in bench/server.ts: engine instances without start() that drain inline after each
 * push. INSTANCES concurrent instances push PUSHES single-row transactions; then a pull after 1,000 changes.
 * Requires CLIENTDB_TEST_PG.
 */
const PG_URL = process.env.CLIENTDB_TEST_PG;
if (!PG_URL) throw new Error("Set CLIENTDB_TEST_PG");
const INSTANCES = Number(process.env.INSTANCES ?? 8);
const PUSHES = Number(process.env.PUSHES ?? 1000);
const ISSUES = 2000;

const isMember = defineRule(issuesSchema, "team", (team, $) => team.members.some((m) => m.userId.is($.viewer.id)), { name: "team.member" });
const permissions = definePermissions(issuesSchema, [
  defineModelRules(issuesSchema, "user", { read: (u, $) => $.or(u.id.is($.viewer.id), u.memberships.some((m) => isMember(m.team))) }),
  defineModelRules(issuesSchema, "team", { read: (t) => isMember(t) }),
  defineModelRules(issuesSchema, "teamMember", { read: (m) => isMember(m.team) }),
  defineModelRules(issuesSchema, "issue", { read: (i) => isMember(i.team), update: { when: (i) => isMember(i.team), fields: ["title"] } }),
  defineModelRules(issuesSchema, "comment", { read: (c, $) => $.canRead(c.issue) }),
]);

async function main() {
  const name = `clientdb_bench_serverless_${Date.now()}`;
  const admin = new pg.Client({ connectionString: PG_URL });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${name}`);
  const url = new URL(PG_URL!);
  url.pathname = `/${name}`;
  const pool = new pg.Pool({ connectionString: url.toString(), max: 20 });
  const setup = createEngine({ schema: issuesSchema, permissions, database: pool });
  await setup.migrate();
  const tenant = "bench";
  const [alice, team] = [generateId(), generateId()];
  try {
    await setup.systemWrite(
      [
        { type: "create", model: "user", id: alice, data: { id: alice, name: "Alice" } },
        { type: "create", model: "team", id: team, data: { id: team, name: "T" } },
        { type: "create", model: "teamMember", id: generateId(), data: { id: generateId(), userId: alice, teamId: team, role: "admin" } },
      ],
      { tenant },
    );
    const issueIds = Array.from({ length: ISSUES }, () => generateId());
    for (let start = 0; start < ISSUES; start += 500) {
      await setup.systemWrite(
        issueIds.slice(start, start + 500).map((id, i) => ({ type: "create" as const, model: "issue", id, data: { id, teamId: team, title: `Issue ${start + i}`, hidden: false, assigneeId: null, updatedAt: i, archivedAt: null, archivedBy: null } })),
        { tenant },
      );
    }
    await setup.sequenceNow();
    const session = createSession(alice, { tenant });
    const instances = Array.from({ length: INSTANCES }, () => createEngine({ schema: issuesSchema, permissions, database: pool }));
    let next = 0;
    const t0 = performance.now();
    await Promise.all(
      instances.map(async (instance, index) => {
        while (next < PUSHES) {
          const i = next++;
          await instance.push({ session, clientId: `lambda-${index}`, transactions: [{ clientId: `lambda-${index}`, clientTransactionId: generateId(), operations: [{ type: "update", model: "issue", id: issueIds[i % ISSUES]!, data: { title: `l${i}` } }] }] });
        }
      }),
    );
    const throughput = Math.round(PUSHES / ((performance.now() - t0) / 1000));

    const handler = createFetchHandler(instances[0]!, { session: () => ({ viewer: alice, tenant }) });
    const call = async (body: unknown, planHash?: string) => {
      const headers = { "content-type": "application/json", ...clientHeaders({ schema: issuesSchema.id, clientId: "bench-http", planHash }) };
      const response = await handler(new Request("http://bench/sync/pull", { method: "POST", headers, body: JSON.stringify(body) }));
      if (!response.ok) throw new Error(`pull: ${response.status} ${await response.text()}`);
      return response.text();
    };
    const headNow = async (): Promise<string> => {
      const row = (await pool.query(`SELECT h.head, l.nonce FROM clientdb.head h LEFT JOIN clientdb.log l ON l.position = h.head WHERE h.id = 1`)).rows[0];
      return Number(row.head) === 0 ? "0" : `${row.head}-${row.nonce}`;
    };
    // A bootstrap's meta names the viewer's tokens and plan (a pull's doesn't).
    const bootstrap = await handler(new Request("http://bench/sync/bootstrap?load=lazy", { headers: clientHeaders({ schema: issuesSchema.id, clientId: "bench-http" }) }));
    const meta = JSON.parse((await bootstrap.text()).split("\n")[0]!) as { tokens: string[]; planHash: string };
    const pullTimes: number[] = [];
    let bytes = 0;
    for (let round = 0; round < 5; round++) {
      const before = await headNow();
      for (let i = 0; i < 1000; i += 50) {
        await setup.systemWrite(issueIds.slice(i, i + 50).map((id, j) => ({ type: "update" as const, model: "issue", id, data: { title: `bulk ${round} ${i + j}` } })), { tenant });
      }
      await setup.sequenceNow();
      const t1 = performance.now();
      bytes = (await call({ sinceSyncId: before, knownTokens: meta.tokens }, meta.planHash)).length;
      pullTimes.push(performance.now() - t1);
    }
    const median = [...pullTimes].sort((a, b) => a - b)[2]!;
    console.log(JSON.stringify({ instances: INSTANCES, pushes: PUSHES, serverlessThroughput: throughput, pullAfter1000ChangesMs: +median.toFixed(1), pullAfter1000ChangesBytes: bytes }));
  } finally {
    await pool.end();
    await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
    await admin.end();
  }
}

await main();
