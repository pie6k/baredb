import { mkdirSync, writeFileSync } from "node:fs";
import { performance } from "node:perf_hooks";
import pg from "pg";
import { issuesSchema, type IssuesSchema } from "@clientdb/fixtures";
import { generateId } from "@clientdb/schema";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { createSyncClient } from "@clientdb/client";
import { connectClient, createEngine, createSyncServer, definePermissions, MemorySnapshotStore, type RowRef } from "@clientdb/server";

/**
 * Server benchmark on the issues example (design doc §3.5): one team, VISIBLE + HIDDEN issues.
 * Requires CLIENTDB_TEST_PG (a Postgres URL with CREATE DATABASE rights).
 */
const PG_URL = process.env.CLIENTDB_TEST_PG;
if (!PG_URL) throw new Error("Set CLIENTDB_TEST_PG");
const VISIBLE = Number(process.env.VISIBLE ?? 20_000);
const HIDDEN = Number(process.env.HIDDEN ?? 5_000);

const permissions = definePermissions(issuesSchema, { viewer: "user" }, ({ viewer, and, or, not, named }) => {
  const memberOf = (t: RowRef<IssuesSchema, "team">) => named("team.member", t.members.some((m) => m.userId.is(viewer.id)));
  const adminOf = (t: RowRef<IssuesSchema, "team">) => named("team.admin", t.members.some((m) => and(m.userId.is(viewer.id), m.role.is("admin"))));
  return {
    user: { read: (u) => or(u.id.is(viewer.id), u.memberships.some((m) => memberOf(m.team))) },
    team: { read: (t) => memberOf(t) },
    teamMember: { read: (m) => memberOf(m.team), update: { when: (m) => adminOf(m.team), fields: ["role"] } },
    issue: {
      read: (i) => or(and(not(i.hidden), memberOf(i.team)), and(i.hidden, adminOf(i.team))),
      update: { when: (i) => memberOf(i.team), fields: { title: true, hidden: (i) => adminOf(i.team) } },
    },
    comment: { read: (c) => c.issue.canRead() },
  };
});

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
  const engine = createEngine({ schema: issuesSchema, permissions, pool, snapshotStore });
  await engine.install();
  await engine.start();
  const tenant = "bench";
  const alice = generateId();
  const bob = generateId();
  const team = generateId();
  const bobMembership = generateId();
  const results: Record<string, unknown> = { visible: VISIBLE, hidden: HIDDEN };

  try {
    await engine.systemWrite(tenant, [
      { op: "create", model: "user", id: alice, data: { id: alice, name: "Alice" } },
      { op: "create", model: "user", id: bob, data: { id: bob, name: "Bob" } },
      { op: "create", model: "team", id: team, data: { id: team, name: "T" } },
      { op: "create", model: "teamMember", id: generateId(), data: { id: generateId(), userId: alice, teamId: team, role: "admin" } },
      { op: "create", model: "teamMember", id: bobMembership, data: { id: bobMembership, userId: bob, teamId: team, role: "member" } },
    ]);

    // Seeding through the engine (routing + outbox per transaction), 500 rows per transaction.
    const issueIds: string[] = [];
    const s0 = performance.now();
    const total = VISIBLE + HIDDEN;
    for (let start = 0; start < total; start += 500) {
      const ops = [];
      for (let i = start; i < Math.min(total, start + 500); i++) {
        const issueId = generateId();
        issueIds.push(issueId);
        ops.push({ op: "create" as const, model: "issue", id: issueId, data: { id: issueId, teamId: team, title: `Issue ${i}`, hidden: i >= VISIBLE, assigneeId: null, updatedAt: i, archivedAt: null, archivedBy: null } });
      }
      await engine.systemWrite(tenant, ops);
    }
    await engine.idle();
    results.seedRowsPerSec = Math.round(total / ((performance.now() - s0) / 1000));

    // Bootstrap (cold, full) for the admin and the member.
    const b0 = performance.now();
    const aliceClient = await connectClient(engine, { schema: issuesSchema, tenantId: tenant, viewerId: alice });
    results.bootstrapAdminMs = +(performance.now() - b0).toFixed(1);
    results.bootstrapAdminRows = aliceClient.db.issue.count;
    const b1 = performance.now();
    const bobClient = await connectClient(engine, { schema: issuesSchema, tenantId: tenant, viewerId: bob });
    results.bootstrapMemberMs = +(performance.now() - b1).toFixed(1);
    results.bootstrapMemberRows = bobClient.db.issue.count;

    // Sequential mutation latency (server side, one transaction each) and commit → other client latency.
    const mutate: number[] = [];
    const deliver: number[] = [];
    for (let i = 0; i < 200; i++) {
      const target = issueIds[i]!;
      const t0 = performance.now();
      const result = await engine.mutate({ tenantId: tenant, viewerId: alice, clientId: null }, { clientId: "bench", clientTxId: generateId(), ops: [{ op: "update", model: "issue", id: target, data: { title: `t${i}` } }] });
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
          const result = await engine.mutate({ tenantId: tenant, viewerId: alice, clientId: null }, { clientId: "bench", clientTxId: generateId(), ops: [{ op: "update", model: "issue", id: issueIds[i % VISIBLE]!, data: { title: `c${i}` } }] });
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
      const ops = Array.from({ length: 50 }, (_, j) => ({ op: "update" as const, model: "issue", id: issueIds[i + j]!, data: { title: `offline ${i + j}` } }));
      await engine.systemWrite(tenant, ops);
    }
    await engine.idle();
    const r0 = performance.now();
    await bobClient.reconnect();
    await engine.idle();
    results.catchUp1000Ms = +(performance.now() - r0).toFixed(1);

    // Access change end to end: promote Bob, wait until all hidden issues are usable on his client.
    const p0 = performance.now();
    const promote = await engine.mutate({ tenantId: tenant, viewerId: alice, clientId: null }, { clientId: "bench", clientTxId: generateId(), ops: [{ op: "update", model: "teamMember", id: bobMembership, data: { role: "admin" } }] });
    if (!promote.ok) throw new Error(promote.rejection.message);
    while (bobClient.db.issue.count < total) await new Promise((r) => setImmediate(r));
    results.promoteToHiddenUsableMs = +(performance.now() - p0).toFixed(1);
    const d0 = performance.now();
    await engine.mutate({ tenantId: tenant, viewerId: alice, clientId: null }, { clientId: "bench", clientTxId: generateId(), ops: [{ op: "update", model: "teamMember", id: bobMembership, data: { role: "member" } }] });
    while (bobClient.db.issue.count > VISIBLE) await new Promise((r) => setImmediate(r));
    results.demoteToEvictedMs = +(performance.now() - d0).toFixed(1);

    // Row move: hide one issue → members get a move-out.
    const h0 = performance.now();
    await engine.mutate({ tenantId: tenant, viewerId: alice, clientId: null }, { clientId: "bench", clientTxId: generateId(), ops: [{ op: "update", model: "issue", id: issueIds[0]!, data: { hidden: true } }] });
    while (bobClient.db.issue.get(issueIds[0]!)) await new Promise((r) => setImmediate(r));
    results.hideToMoveOutMs = +(performance.now() - h0).toFixed(1);

    // HTTP: streamed NDJSON bootstrap into a real client, cold cache vs warm snapshot cache.
    const sync = createSyncServer(engine, { authenticate: ({ url }) => ({ tenantId: tenant, viewerId: url.searchParams.get("token") }) });
    const server = createServer();
    sync.attach(server);
    await new Promise<void>((resolve) => server.listen(0, resolve));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/sync`;
    const httpBootstrap = async () => {
      const t0 = performance.now();
      const client = createSyncClient({ schema: issuesSchema, url, auth: () => alice, viewerId: alice });
      await client.ready();
      const ms = performance.now() - t0;
      const rows = client.db.issue.count;
      await client.close();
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
      const ops = Array.from({ length: 500 }, () => {
        const id = generateId();
        return { op: "create" as const, model: "comment", id, data: { id, issueId: parent, body: "c" } };
      });
      await engine.systemWrite(tenant, ops);
    }
    await engine.idle();
    const subtree: Record<string, number> = {};
    for (const bulk of [false, true]) {
      (engine.options as { bulkInherit?: boolean }).bulkInherit = bulk;
      const times: number[] = [];
      for (let i = 0; i < 4; i++) {
        const t0 = performance.now();
        const r = await engine.mutate({ tenantId: tenant, viewerId: alice, clientId: null }, { clientId: "bench", clientTxId: generateId(), ops: [{ op: "update", model: "issue", id: parent, data: { hidden: i % 2 === 0 } }] });
        if (!r.ok) throw new Error(r.rejection.message);
        times.push(performance.now() - t0);
      }
      subtree[bulk ? "bulkMs" : "perRowMs"] = +percentile(times, 50).toFixed(1);
    }
    results.hideIssueWith2000CommentsMs = subtree;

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
