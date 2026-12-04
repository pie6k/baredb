import { mkdirSync, writeFileSync } from "node:fs";
import { performance } from "node:perf_hooks";
import pg from "pg";
import { issuesSchema } from "@clientdb/fixtures";
import { generateId } from "@clientdb/schema";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { createDatabaseClient } from "@clientdb/client";
import { clientHeaders } from "@clientdb/core";
import { connectClient, createEngine, createFetchHandler, createSession, createSyncServer, defineModelRules, definePermissions, defineRule, MemorySnapshotStore, requestToken } from "@clientdb/server";

/**
 * Server benchmark on the issues example (design doc §3.5): one team, VISIBLE + HIDDEN issues.
 * Requires CLIENTDB_TEST_PG (a Postgres URL with CREATE DATABASE rights).
 */
const PG_URL = process.env.CLIENTDB_TEST_PG;
if (!PG_URL) throw new Error("Set CLIENTDB_TEST_PG");
const VISIBLE = Number(process.env.VISIBLE ?? 20_000);
const HIDDEN = Number(process.env.HIDDEN ?? 5_000);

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

const percentile = (values: number[], p: number) => {
  const sorted = [...values].sort((a, b) => a - b);
  return +sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))]!.toFixed(2);
};

async function main() {
  const name = `clientdb_bench_${Date.now()}`;
  const admin = new pg.Client({ connectionString: PG_URL });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${name}`);
  const url = new URL(PG_URL!);
  url.pathname = `/${name}`;
  const pool = new pg.Pool({ connectionString: url.toString(), max: 20 });
  const snapshotStore = new MemorySnapshotStore();
  const engine = createEngine({ schema: issuesSchema, permissions, database: pool, snapshotStore });
  await engine.migrate();
  await engine.start();
  const tenant = "bench";
  const alice = generateId();
  const bob = generateId();
  const team = generateId();
  const bobMembership = generateId();
  const results: Record<string, unknown> = { visible: VISIBLE, hidden: HIDDEN };

  try {
    await engine.systemWrite([
      { type: "create", model: "user", id: alice, data: { id: alice, name: "Alice" } },
      { type: "create", model: "user", id: bob, data: { id: bob, name: "Bob" } },
      { type: "create", model: "team", id: team, data: { id: team, name: "T" } },
      { type: "create", model: "teamMember", id: generateId(), data: { id: generateId(), userId: alice, teamId: team, role: "admin" } },
      { type: "create", model: "teamMember", id: bobMembership, data: { id: bobMembership, userId: bob, teamId: team, role: "member" } },
    ], { tenant });

    // Seeding through the engine (routing + outbox per transaction), 500 rows per transaction.
    const issueIds: string[] = [];
    const s0 = performance.now();
    const total = VISIBLE + HIDDEN;
    for (let start = 0; start < total; start += 500) {
      const operations = [];
      for (let i = start; i < Math.min(total, start + 500); i++) {
        const issueId = generateId();
        issueIds.push(issueId);
        operations.push({ type: "create" as const, model: "issue", id: issueId, data: { id: issueId, teamId: team, title: `Issue ${i}`, hidden: i >= VISIBLE, assigneeId: null, updatedAt: i, archivedAt: null, archivedBy: null } });
      }
      await engine.systemWrite(operations, { tenant });
    }
    await engine.idle();
    results.seedRowsPerSec = Math.round(total / ((performance.now() - s0) / 1000));

    // Bootstrap (cold, full) for the admin and the member.
    const b0 = performance.now();
    const aliceClient = await connectClient(engine, { schema: issuesSchema, tenant: tenant, viewer: alice });
    results.bootstrapAdminMs = +(performance.now() - b0).toFixed(1);
    results.bootstrapAdminRows = aliceClient.db.issue.count;
    const b1 = performance.now();
    const bobClient = await connectClient(engine, { schema: issuesSchema, tenant: tenant, viewer: bob });
    results.bootstrapMemberMs = +(performance.now() - b1).toFixed(1);
    results.bootstrapMemberRows = bobClient.db.issue.count;

    // Sequential mutation latency (server side, one transaction each) and commit → other client latency.
    const aliceSession = createSession(alice, { tenant });
    const mutate: number[] = [];
    const deliver: number[] = [];
    for (let i = 0; i < 200; i++) {
      const target = issueIds[i]!;
      const t0 = performance.now();
      const result = await engine.mutate({ session: aliceSession, clientId: null }, { clientId: "bench", clientTransactionId: generateId(), operations: [{ type: "update", model: "issue", id: target, data: { title: `t${i}` } }] });
      if (!result.ok) throw new Error(result.rejection.message);
      mutate.push(performance.now() - t0);
      while (bobClient.db.issue.get(target)?.title !== `t${i}`) await new Promise((r) => setImmediate(r));
      deliver.push(performance.now() - t0);
    }
    results.mutationMs = { p50: percentile(mutate, 50), p99: percentile(mutate, 99) };
    results.commitToClientMs = { p50: percentile(deliver, 50), p99: percentile(deliver, 99) };

    // Throughput: 2,000 single-row transactions with 16 concurrent writers.
    const N = 2000;
    const t1 = performance.now();
    let next = 0;
    await Promise.all(
      Array.from({ length: 16 }, async () => {
        while (next < N) {
          const i = next++;
          const result = await engine.mutate({ session: aliceSession, clientId: null }, { clientId: "bench", clientTransactionId: generateId(), operations: [{ type: "update", model: "issue", id: issueIds[i % VISIBLE]!, data: { title: `c${i}` } }] });
          if (!result.ok) throw new Error(result.rejection.message);
        }
      }),
    );
    const committed = performance.now();
    await engine.idle();
    results.throughput = { txPerSecCommitted: Math.round(N / ((committed - t1) / 1000)), txPerSecDelivered: Math.round(N / ((performance.now() - t1) / 1000)) };

    // Catch-up after 1,000 changes while offline.
    bobClient.disconnect();
    for (let i = 0; i < 1000; i += 50) {
      const operations = Array.from({ length: 50 }, (_, j) => ({ type: "update" as const, model: "issue", id: issueIds[i + j]!, data: { title: `offline ${i + j}` } }));
      await engine.systemWrite(operations, { tenant });
    }
    await engine.idle();
    const r0 = performance.now();
    await bobClient.reconnect();
    await engine.idle();
    results.catchUp1000Ms = +(performance.now() - r0).toFixed(1);

    // Access change end to end: promote Bob, wait until all hidden issues are usable on his client.
    const p0 = performance.now();
    const promote = await engine.mutate({ session: aliceSession, clientId: null }, { clientId: "bench", clientTransactionId: generateId(), operations: [{ type: "update", model: "teamMember", id: bobMembership, data: { role: "admin" } }] });
    if (!promote.ok) throw new Error(promote.rejection.message);
    while (bobClient.db.issue.count < total) await new Promise((r) => setImmediate(r));
    results.promoteToHiddenUsableMs = +(performance.now() - p0).toFixed(1);
    const d0 = performance.now();
    await engine.mutate({ session: aliceSession, clientId: null }, { clientId: "bench", clientTransactionId: generateId(), operations: [{ type: "update", model: "teamMember", id: bobMembership, data: { role: "member" } }] });
    while (bobClient.db.issue.count > VISIBLE) await new Promise((r) => setImmediate(r));
    results.demoteToEvictedMs = +(performance.now() - d0).toFixed(1);

    // Row move: hide one issue → members get a move-out.
    const h0 = performance.now();
    await engine.mutate({ session: aliceSession, clientId: null }, { clientId: "bench", clientTransactionId: generateId(), operations: [{ type: "update", model: "issue", id: issueIds[0]!, data: { hidden: true } }] });
    while (bobClient.db.issue.get(issueIds[0]!)) await new Promise((r) => setImmediate(r));
    results.hideToMoveOutMs = +(performance.now() - h0).toFixed(1);

    // HTTP: streamed NDJSON bootstrap into a real client, cold cache vs warm snapshot cache.
    const sync = createSyncServer(engine, {
      session: (request) => {
        const viewer = requestToken(request);
        return viewer ? { viewer, tenant } : null;
      },
    });
    const server = createServer();
    sync.attach(server);
    await new Promise<void>((resolve) => server.listen(0, resolve));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/sync`;
    const httpBootstrap = async () => {
      const t0 = performance.now();
      const client = createDatabaseClient({ schema: issuesSchema, url, live: true, token: () => alice });
      await client.$ready();
      const ms = performance.now() - t0;
      const rows = client.issue.count;
      await client.$close();
      return { ms: +ms.toFixed(1), rows };
    };
    const misses0 = engine.stats.snapshotMisses;
    const cold = await httpBootstrap();
    const warm = await httpBootstrap();
    results.httpBootstrapAdmin = { coldMs: cold.ms, warmCacheMs: warm.ms, rows: warm.rows, cacheMissesCold: engine.stats.snapshotMisses - misses0 };
    sync.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));

    // Owned subtree: one issue with 2,000 comments; hiding it re-tags every comment.
    const parent = issueIds[1]!;
    for (let start = 0; start < 2000; start += 500) {
      const operations = Array.from({ length: 500 }, () => {
        const id = generateId();
        return { type: "create" as const, model: "comment", id, data: { id, issueId: parent, body: "c" } };
      });
      await engine.systemWrite(operations, { tenant });
    }
    await engine.idle();
    const subtree: Record<string, number> = {};
    for (const bulk of [false, true]) {
      (engine.options as { bulkInherit?: boolean }).bulkInherit = bulk;
      const times: number[] = [];
      for (let i = 0; i < 4; i++) {
        const t0 = performance.now();
        const r = await engine.mutate({ session: aliceSession, clientId: null }, { clientId: "bench", clientTransactionId: generateId(), operations: [{ type: "update", model: "issue", id: parent, data: { hidden: i % 2 === 0 } }] });
        if (!r.ok) throw new Error(r.rejection.message);
        times.push(performance.now() - t0);
      }
      subtree[bulk ? "bulkMs" : "perRowMs"] = +percentile(times, 50).toFixed(1);
    }
    results.hideIssueWith2000CommentsMs = subtree;

    // Socket-free (serverless) mode: separate engine instances without start(), sequencing inline.
    const lambda = createEngine({ schema: issuesSchema, permissions, database: pool });
    const handler = createFetchHandler(lambda, {
      session: (request) => {
        const viewer = request.headers.get("x-viewer");
        return viewer ? { viewer, tenant } : null;
      },
    });
    const call = async (path: string, body: unknown, planHash?: string) => {
      const headers = { "content-type": "application/json", "x-viewer": alice, ...clientHeaders({ schema: issuesSchema.id, clientId: "bench-http", planHash }) };
      const response = await handler(new Request(`http://bench/sync/${path}`, { method: "POST", headers, body: JSON.stringify(body) }));
      if (!response.ok) throw new Error(`${path}: ${response.status} ${await response.text()}`);
      return response.text();
    };
    const headNow = async (): Promise<string> => {
      const row = (await pool.query(`SELECT h.head, l.nonce FROM clientdb.head h LEFT JOIN clientdb.log l ON l.position = h.head WHERE h.id = 1`)).rows[0];
      return Number(row.head) === 0 ? "0" : `${row.head}-${row.nonce}`;
    };
    // Like a real client, send the tokens and plan we already hold: a bootstrap's meta names them (a pull's doesn't).
    const bootstrap = await handler(new Request("http://bench/sync/bootstrap?load=lazy", { headers: { "x-viewer": alice, ...clientHeaders({ schema: issuesSchema.id, clientId: "bench-http" }) } }));
    const meta = JSON.parse((await bootstrap.text()).split("\n")[0]!) as { tokens: string[]; planHash: string };
    const known = { knownTokens: meta.tokens };
    const pushTimes: number[] = [];
    const emptyPull: number[] = [];
    const roundTrip: number[] = [];
    for (let i = 0; i < 100; i++) {
      const t0 = performance.now();
      await lambda.push({ session: aliceSession, clientId: "bench-http", transactions: [{ clientId: "bench-http", clientTransactionId: generateId(), operations: [{ type: "update", model: "issue", id: issueIds[i]!, data: { title: `http ${i}` } }] }] });
      pushTimes.push(performance.now() - t0);
      const since = await headNow();
      const t1 = performance.now();
      await call("pull", { sinceSyncId: since, ...known }, meta.planHash);
      emptyPull.push(performance.now() - t1);
      const t2 = performance.now();
      await call("pull", { sinceSyncId: since, ...known, transactions: [{ clientId: "bench-http", clientTransactionId: generateId(), operations: [{ type: "update", model: "issue", id: issueIds[i]!, data: { title: `rt ${i}` } }] }] }, meta.planHash);
      roundTrip.push(performance.now() - t2);
    }
    const before = await headNow();
    for (let i = 0; i < 1000; i += 50) {
      await lambda.systemWrite(Array.from({ length: 50 }, (_, j) => ({ type: "update" as const, model: "issue", id: issueIds[i + j]!, data: { title: `bulk ${i + j}` } })), { tenant });
    }
    const pullStart = performance.now();
    const pulled = await call("pull", { sinceSyncId: before, ...known }, meta.planHash);
    const pull1000Ms = performance.now() - pullStart;
    const lambdas = Array.from({ length: 8 }, () => createEngine({ schema: issuesSchema, permissions, database: pool }));
    const M = 1000;
    let k = 0;
    const lambdaStart = performance.now();
    await Promise.all(
      lambdas.map(async (instance) => {
        while (k < M) {
          const i = k++;
          await instance.push({ session: aliceSession, clientId: `lambda-${i % 8}`, transactions: [{ clientId: `lambda-${i % 8}`, clientTransactionId: generateId(), operations: [{ type: "update", model: "issue", id: issueIds[i % VISIBLE]!, data: { title: `l${i}` } }] }] });
        }
      }),
    );
    results.socketFree = {
      pushWithInlineSequencingMs: { p50: percentile(pushTimes, 50), p99: percentile(pushTimes, 99) },
      emptyPullMs: { p50: percentile(emptyPull, 50), p99: percentile(emptyPull, 99) },
      pushAndPullOneRoundTripMs: { p50: percentile(roundTrip, 50), p99: percentile(roundTrip, 99) },
      pullAfter1000ChangesMs: +pull1000Ms.toFixed(1),
      pullAfter1000ChangesBytes: pulled.length,
      serverlessThroughput8Instances: Math.round(M / ((performance.now() - lambdaStart) / 1000)),
    };

    console.log(JSON.stringify(results, null, 2));
    mkdirSync(new URL("./results/", import.meta.url), { recursive: true });
    writeFileSync(new URL("./results/server.json", import.meta.url), JSON.stringify({ node: process.version, date: new Date().toISOString(), results }, null, 2));
  } finally {
    await engine.stop();
    await pool.end();
    await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
    await admin.end();
  }
}

await main();
