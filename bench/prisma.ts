import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { performance } from "node:perf_hooks";
import pg from "pg";
import { PrismaPg } from "@prisma/adapter-pg";
import { generateId } from "@clientdb/schema";
import { prismaExecutor } from "@clientdb/prisma";
import { connectClient, createEngine, NativeTables, type SyncEngine } from "@clientdb/server";
import { PrismaClient } from "../packages/prisma/test/sharekit/generated/prisma/client";
import { sharekitPermissions, sharekitSchema } from "../packages/prisma/test/sharekit/sharekit";

/**
 * ShareKit's schema on engine-owned tables vs Prisma-managed tables (the mapping `fromPrisma` attaches).
 * Requires CLIENTDB_TEST_PG and `yarn workspace @clientdb/prisma generate`.
 */
const PG_URL = process.env.CLIENTDB_TEST_PG;
if (!PG_URL) throw new Error("Set CLIENTDB_TEST_PG");
const UPLOADS = Number(process.env.UPLOADS ?? 10_000);
const ROUNDS = 200;
const SHAREKIT = fileURLToPath(new URL("../packages/prisma/test/sharekit/", import.meta.url));
const PRISMA_CLI = createRequire(new URL("../packages/prisma/package.json", import.meta.url)).resolve("prisma/build/index.js");

const percentile = (values: number[], p: number) => {
  const sorted = [...values].sort((a, b) => a - b);
  return +sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))]!.toFixed(2);
};

async function database(prefix: string) {
  const name = `${prefix}_${Date.now()}`;
  const admin = new pg.Client({ connectionString: PG_URL });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${name}`);
  await admin.end();
  const url = new URL(PG_URL!);
  url.pathname = `/${name}`;
  return {
    url: url.toString(),
    async drop() {
      const cleanup = new pg.Client({ connectionString: PG_URL });
      await cleanup.connect();
      await cleanup.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
      await cleanup.end();
    },
  };
}

interface World {
  engine: SyncEngine;
  alice: string;
  team: string;
  link: string;
}

async function measure(label: string, world: World, results: Record<string, unknown>) {
  const { engine, alice, team, link } = world;
  const b0 = performance.now();
  const client = await connectClient(engine, { schema: sharekitSchema, tenant: "default", viewer: alice });
  results[`${label}.bootstrapMs`] = +(performance.now() - b0).toFixed(1);
  if (client.db.upload.all.length !== UPLOADS) throw new Error(`${label}: expected ${UPLOADS} uploads, got ${client.db.upload.all.length}`);
  const latencies: number[] = [];
  const entity = client.db.uploadLink.get(link)!;
  for (let i = 0; i < ROUNDS; i++) {
    const t0 = performance.now();
    await entity.update({ title: `title ${i}` }).confirmed;
    latencies.push(performance.now() - t0);
  }
  results[`${label}.updateP50Ms`] = percentile(latencies, 50);
  results[`${label}.updateP99Ms`] = percentile(latencies, 99);
  const created: number[] = [];
  for (let i = 0; i < ROUNDS; i++) {
    const t0 = performance.now();
    const row = client.db.uploadLink.create({ teamId: team, slug: `s${i}-${label}`, title: "x", allowedMimeTypes: ["image/png"], maxFileSizeBytes: 5 * 2 ** 30 });
    await engine.idle();
    if (!row.id) throw new Error("no id");
    created.push(performance.now() - t0);
  }
  results[`${label}.createP50Ms`] = percentile(created, 50);
  client.disconnect();
}

async function main() {
  const results: Record<string, unknown> = { uploads: UPLOADS, files: UPLOADS };

  // Engine-owned tables.
  {
    const db = await database("clientdb_bench_native");
    const pool = new pg.Pool({ connectionString: db.url, max: 20 });
    const engine = createEngine({ schema: sharekitSchema, permissions: sharekitPermissions, database: pool, tables: new NativeTables(sharekitSchema) });
    await engine.migrate();
    await engine.start();
    const alice = "user_alice";
    const team = generateId();
    const link = generateId();
    const now = Date.now();
    await engine.systemWrite([
      { type: "create", model: "user", id: alice, data: { id: alice, name: "alice", email: "a@x", emailVerified: false, createdAt: now, updatedAt: now } },
      { type: "create", model: "team", id: team, data: { id: team, slug: "acme", name: "Acme" } },
      { type: "create", model: "teamMember", id: generateId(), data: { teamId: team, userId: alice, role: "OWNER" } },
      { type: "create", model: "uploadLink", id: link, data: { id: link, teamId: team, slug: "inbox", title: "Inbox" } },
    ], { tenant: "default" });
    const s0 = performance.now();
    for (let i = 0; i < UPLOADS; i += 500) {
      const operations = [];
      for (let j = i; j < Math.min(UPLOADS, i + 500); j++) {
        const upload = generateId();
        operations.push({ type: "create" as const, model: "upload", id: upload, data: { id: upload, teamId: team, linkId: link, status: "COMPLETE", totalBytes: 2 ** 33 } });
        operations.push({ type: "create" as const, model: "uploadFile", id: generateId(), data: { uploadId: upload, teamId: team, objectKey: `k/${j}`, filename: "f", mimeType: "x", sizeBytes: 2 ** 33 } });
      }
      await engine.systemWrite(operations, { tenant: "default" });
    }
    await engine.idle();
    results["native.seedViaEngineMs"] = +(performance.now() - s0).toFixed(0);
    await measure("native", { engine, alice, team, link }, results);
    await engine.stop();
    await pool.end();
    await db.drop();
  }

  // Prisma-managed tables: schema from `prisma migrate diff`, data written by Prisma, then adopted.
  {
    const db = await database("clientdb_bench_prisma");
    const ddl = execFileSync(process.execPath, [PRISMA_CLI, "migrate", "diff", "--from-empty", "--to-schema", "schema.prisma", "--script"], {
      cwd: SHAREKIT,
      env: { ...process.env, PRISMA_HIDE_UPDATE_MESSAGE: "1" },
    }).toString();
    const pool = new pg.Pool({ connectionString: db.url, max: 20 });
    await pool.query(ddl);
    const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: db.url }) });
    const alice = "user_alice";
    await prisma.user.create({ data: { id: alice, name: "alice", email: "a@x" } });
    const team = (await prisma.team.create({ data: { slug: "acme", name: "Acme" } })).id;
    await prisma.teamMember.create({ data: { teamId: team, userId: alice, role: "OWNER" } });
    const link = (await prisma.uploadLink.create({ data: { teamId: team, slug: "inbox", title: "Inbox" } })).id;
    const s0 = performance.now();
    for (let i = 0; i < UPLOADS; i += 1000) {
      const uploads = Array.from({ length: Math.min(1000, UPLOADS - i) }, (_, j) => ({ id: generateId(), teamId: team, linkId: link, status: "COMPLETE" as const, totalBytes: 2n ** 33n, uploadTokenHash: `t${i + j}` }));
      await prisma.upload.createMany({ data: uploads });
      await prisma.uploadFile.createMany({ data: uploads.map((u, j) => ({ uploadId: u.id, teamId: team, objectKey: `k/${i + j}`, filename: "f", mimeType: "x", sizeBytes: 2n ** 33n })) });
    }
    results["prisma.seedViaPrismaMs"] = +(performance.now() - s0).toFixed(0);

    const engine = createEngine({ schema: sharekitSchema, permissions: sharekitPermissions, database: pool });
    const a0 = performance.now();
    await engine.migrate();
    results["prisma.adoptMs"] = +(performance.now() - a0).toFixed(0);
    await engine.start();
    await measure("prisma", { engine, alice, team, link }, results);

    // App writes through Prisma: plain transaction vs the same transaction + engine.changed.
    const plain: number[] = [];
    const tracked: number[] = [];
    for (let i = 0; i < ROUNDS; i++) {
      for (const track of [false, true]) {
        const t0 = performance.now();
        await prisma.$transaction(async (tx) => {
          const u = await tx.upload.create({ data: { teamId: team, uploadTokenHash: `b${i}${track}`, files: { create: [{ teamId: team, objectKey: `b/${i}/${track}`, filename: "f", mimeType: "x", sizeBytes: 1n }] } }, include: { files: true } });
          if (track) await engine.changed({ upload: [u.id], uploadFile: [u.files[0]!.id] }, { transaction: prismaExecutor(tx) });
        });
        (track ? tracked : plain).push(performance.now() - t0);
      }
    }
    results["prisma.appTxP50Ms"] = percentile(plain, 50);
    results["prisma.appTxTrackedP50Ms"] = percentile(tracked, 50);
    await engine.idle();
    await engine.stop();
    await prisma.$disconnect();
    await pool.end();
    await db.drop();
  }

  console.table(results);
  mkdirSync(new URL("./results/", import.meta.url), { recursive: true });
  writeFileSync(new URL(`./results/prisma-${Date.now()}.json`, import.meta.url), JSON.stringify(results, null, 2));
}

await main();
