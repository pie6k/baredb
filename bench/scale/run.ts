import { fork, type ChildProcess } from "node:child_process";
import { cpus, totalmem } from "node:os";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { prepareDatabase, rowCount, rowsPerViewer, type Dataset } from "./dataset";
import { Histogram, now, type LatencySummary } from "./histogram";
import type { ClientReport, Stamp, WriterReport } from "./messages";

/**
 * Scale benchmark orchestrator (`yarn bench:scale`, see bench/README.md). Everything runs on this machine, each
 * role in its own processes: Postgres, the sync server(s), Prisma writers, and simulated or real clients.
 *
 * Environment:
 * - `CLIENTDB_TEST_PG`: a Postgres URL with CREATE DATABASE rights (pg_stat_statements is used when installed).
 * - `DATASET`: `100k` (default), `1m`, `10m`, `wide` (large teams, many rows per viewer), or a Dataset as JSON.
 * - `SUITES`: comma-separated, from `rate`, `clients`, `poll`, `bootstrap`, `full` (default: all).
 * - `RATES`, `CLIENTS`, `POLL_CLIENTS`, `STORMS`: comma-separated sweeps; `RATE`, `BASE_CLIENTS`: fixed values.
 * - `WARMUP_S`, `MEASURE_S`: seconds per step (default 5 and 20). `POLL_MS`: polling interval (default 5000).
 * - `INSTANCES`: sync server processes sharing the database (default 1). `POOL_MAX`: pool size per instance.
 * - `SNAPSHOTS=1`: the servers cache bootstrap chunks per group in memory (`MemorySnapshotStore`).
 * - `PROFILE=1`: write a `--cpu-prof` profile of each server process. `LABEL`: names the results file.
 */
const PG = process.env.CLIENTDB_TEST_PG;
if (!PG) throw new Error("Set CLIENTDB_TEST_PG");

const PRESETS: Record<string, Dataset> = {
  "100k": { users: 10_000, activeTeams: 200, teams: 200, issuesPerTeam: 250, commentsPerIssue: 1 },
  "1m": { users: 10_000, activeTeams: 200, teams: 2_000, issuesPerTeam: 250, commentsPerIssue: 1 },
  "10m": { users: 10_000, activeTeams: 200, teams: 20_000, issuesPerTeam: 250, commentsPerIssue: 1 },
  wide: { users: 10_000, activeTeams: 20, teams: 20, issuesPerTeam: 5_000, commentsPerIssue: 1 },
};
const datasetName = process.env.DATASET ?? "100k";
const datasetLabel = PRESETS[datasetName] ? datasetName : "custom";
const dataset: Dataset = PRESETS[datasetName] ?? (JSON.parse(datasetName) as Dataset);
const list = (name: string, fallback: number[]) => (process.env[name] ? process.env[name]!.split(",").map(Number) : fallback);
const suites = (process.env.SUITES ?? "rate,clients,poll,bootstrap,full").split(",");
const warmupSeconds = Number(process.env.WARMUP_S ?? 5);
const measureSeconds = Number(process.env.MEASURE_S ?? 20);
const instances = Number(process.env.INSTANCES ?? 1);
const label = process.env.LABEL ?? "run";
const RESULTS = fileURLToPath(new URL("../results/scale/", import.meta.url));
mkdirSync(RESULTS, { recursive: true });

const log = (message: string) => console.log(`[${new Date().toISOString().slice(11, 19)}] ${message}`);
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const tsxArgs = ["--import", "tsx", "--max-old-space-size=8192"];

/* ------------------------------------------------------------------------------------------------
 * Processes
 * ---------------------------------------------------------------------------------------------- */

function spawn(file: string, env: Record<string, string>, execArgv: string[] = []): ChildProcess {
  return fork(fileURLToPath(new URL(file, import.meta.url)), [], { execArgv: [...tsxArgs, ...execArgv], env: { ...process.env, ...env }, stdio: ["ignore", "inherit", "inherit", "ipc"] });
}

function next<T extends { t: string }>(child: ChildProcess, type: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const onMessage = (message: T) => {
      if (message.t !== type) return;
      child.off("message", onMessage);
      child.off("exit", onExit);
      resolve(message);
    };
    const onExit = (code: number | null) => reject(new Error(`process exited (${code}) while waiting for "${type}"`));
    child.on("message", onMessage);
    child.once("exit", onExit);
  });
}

async function stopAll(children: Iterable<ChildProcess>) {
  await Promise.all(
    [...children].map(
      (child) =>
        new Promise<void>((resolve) => {
          if (child.exitCode !== null) return resolve();
          const timer = setTimeout(() => child.kill("SIGKILL"), 15_000);
          child.once("exit", () => {
            clearTimeout(timer);
            resolve();
          });
          child.send({ t: "stop" });
        }),
    ),
  );
}

/* ------------------------------------------------------------------------------------------------
 * CPU and memory from /proc
 * ---------------------------------------------------------------------------------------------- */

const TICKS = 100;

/** Fields of /proc/<pid>/stat after the command name (index 0 is the state), or null once the process is gone. */
function statFields(pid: number): string[] | null {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    return stat.slice(stat.lastIndexOf(")") + 2).split(" ");
  } catch {
    return null;
  }
}

function processTicks(pid: number): number {
  const fields = statFields(pid);
  return fields ? Number(fields[11]) + Number(fields[12]) : 0;
}

/**
 * CPU of the whole Postgres server since it started: the postmaster's own, its exited (reaped) backends' and its
 * live backends'. Exact across backends that come and go, unlike summing the processes alive at two instants.
 */
function postgresTicks(): number {
  const pids = postgresPids();
  const postmaster = pids.find((pid) => !pids.includes(Number(statFields(pid)?.[1])));
  if (postmaster === undefined) return 0;
  let ticks = 0;
  for (const pid of pids) if (pid !== postmaster) ticks += processTicks(pid);
  const fields = statFields(postmaster);
  if (fields) ticks += Number(fields[11]) + Number(fields[12]) + Number(fields[13]) + Number(fields[14]);
  return ticks;
}

function processRss(pid: number): number {
  try {
    const statm = readFileSync(`/proc/${pid}/statm`, "utf8").split(" ");
    return Number(statm[1]) * 4096;
  } catch {
    return 0;
  }
}

/** Postgres processes (server, backends, background workers). */
function postgresPids(): number[] {
  const pids: number[] = [];
  for (const entry of readdirSync("/proc")) {
    if (!/^\d+$/.test(entry)) continue;
    try {
      if (readFileSync(`/proc/${entry}/comm`, "utf8").trim() === "postgres") pids.push(Number(entry));
    } catch {}
  }
  return pids;
}

function machineTicks(): { busy: number; total: number } {
  const line = readFileSync("/proc/stat", "utf8").split("\n")[0]!.split(/\s+/).slice(1).map(Number);
  const idle = line[3]! + line[4]!;
  const total = line.reduce((sum, value) => sum + value, 0);
  return { busy: total - idle, total };
}

interface CpuSnapshot {
  readonly at: number;
  readonly machine: { busy: number; total: number };
  readonly groups: Record<string, number>;
}

function cpuSnapshot(groups: Record<string, number[]>): CpuSnapshot {
  const out: Record<string, number> = {};
  for (const [name, pids] of Object.entries(groups)) out[name] = pids.reduce((sum, pid) => sum + processTicks(pid), 0);
  out.postgres = postgresTicks();
  return { at: now(), machine: machineTicks(), groups: out };
}

/** CPU per group in percent of one core, and machine-wide in percent of all cores. */
function cpuBetween(before: CpuSnapshot, after: CpuSnapshot) {
  const seconds = (after.at - before.at) / 1000;
  const groups: Record<string, number> = {};
  for (const name of Object.keys(after.groups)) groups[name] = Math.round(((after.groups[name]! - (before.groups[name] ?? 0)) / TICKS / seconds) * 100);
  const machine = Math.round(((after.machine.busy - before.machine.busy) / (after.machine.total - before.machine.total)) * 100);
  return { groups, machine };
}

/* ------------------------------------------------------------------------------------------------
 * The bench world
 * ---------------------------------------------------------------------------------------------- */

interface ServerMetrics {
  cpuMicros: number;
  rss: number;
  heapUsed: number;
  eventLoopP99Ms: number;
  eventLoopMaxMs: number;
  pool: { total: number; idle: number; waiting: number; maxWaiting: number };
  connections: number;
}

interface World {
  database: Awaited<ReturnType<typeof prepareDatabase>>;
  servers: { child: ChildProcess; port: number }[];
  writers: ChildProcess[];
  clientWorkers: ChildProcess[];
  admin: pg.Client;
  statements: boolean;
}

async function startServers(url: string): Promise<World["servers"]> {
  const servers: World["servers"] = [];
  const profileDir = `${RESULTS}profiles/${label}`;
  if (process.env.PROFILE === "1") mkdirSync(profileDir, { recursive: true });
  for (let index = 0; index < instances; index++) {
    const execArgv = process.env.PROFILE === "1" ? ["--cpu-prof", `--cpu-prof-dir=${profileDir}`] : [];
    const child = spawn("./server.ts", { DATABASE_URL: url, POOL_MAX: process.env.POOL_MAX ?? "20" }, execArgv);
    const { port } = await next<{ t: string; port: number }>(child, "listening");
    servers.push({ child, port });
  }
  return servers;
}

async function startWriters(url: string, count: number): Promise<ChildProcess[]> {
  const writers: ChildProcess[] = [];
  for (let index = 0; index < count; index++) {
    const child = spawn("./writer.ts", { DATABASE_URL: url, DATASET: JSON.stringify(dataset), WRITER: String(index), POOL_MAX: process.env.WRITER_POOL ?? "16" });
    await next(child, "ready");
    writers.push(child);
  }
  return writers;
}

function relayStamps(world: World) {
  for (const writer of world.writers) {
    writer.on("message", (message: { t: string; stamps?: Stamp[] }) => {
      if (message.t !== "stamps") return;
      for (const worker of world.clientWorkers) if (worker.connected) worker.send(message);
    });
  }
}

let nextViewer = 0;

/** Starts `count` more clients of `mode`, at most `perWorker` per process, spread over the server instances. */
async function addClients(world: World, count: number, mode: "ws" | "poll" | "full", perWorker: number): Promise<ChildProcess[]> {
  const started: ChildProcess[] = [];
  const waits: Promise<unknown>[] = [];
  for (let first = 0; first < count; first += perWorker) {
    const size = Math.min(perWorker, count - first);
    const viewers = Array.from({ length: size }, () => nextViewer++ % dataset.users);
    const server = world.servers[(world.clientWorkers.length + started.length) % world.servers.length]!;
    const env = { BASE: `http://127.0.0.1:${server.port}`, VIEWERS: JSON.stringify(viewers), DATASET: JSON.stringify(dataset), MODE: mode, POLL_MS: process.env.POLL_MS ?? "5000", RAMP: process.env.RAMP ?? "400" };
    const child = spawn(mode === "full" ? "./fullClients.ts" : "./clients.ts", env);
    started.push(child);
    waits.push(next(child, "started"));
  }
  world.clientWorkers.push(...started);
  await Promise.all(waits);
  return started;
}

async function serverMetrics(world: World): Promise<ServerMetrics[]> {
  return Promise.all(world.servers.map(async (server) => (await fetch(`http://127.0.0.1:${server.port}/bench/metrics`)).json() as Promise<ServerMetrics>));
}

async function dbCounters(world: World) {
  const row = (await world.admin.query(`SELECT xact_commit, tup_inserted, tup_updated, tup_deleted, tup_returned, tup_fetched, blks_read, blks_hit FROM pg_stat_database WHERE datname = $1`, [world.database.name])).rows[0];
  return Object.fromEntries(Object.entries(row).map(([key, value]) => [key, Number(value)])) as Record<string, number>;
}

async function activity(world: World) {
  const rows = (await world.admin.query(`SELECT state, count(*)::int AS n FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid() GROUP BY state`, [world.database.name])).rows;
  return Object.fromEntries(rows.map((row) => [row.state ?? "unknown", row.n])) as Record<string, number>;
}

async function topStatements(world: World) {
  if (!world.statements) return [];
  const rows = (
    await world.admin.query(
      `SELECT left(regexp_replace(query, '\\s+', ' ', 'g'), 160) AS query, calls, round(total_exec_time::numeric, 1) AS total_ms, round(mean_exec_time::numeric, 3) AS mean_ms, rows
       FROM pg_stat_statements WHERE dbid = (SELECT oid FROM pg_database WHERE datname = $1) ORDER BY total_exec_time DESC LIMIT 12`,
      [world.database.name],
    )
  ).rows;
  return rows.map((row) => ({ query: row.query as string, calls: Number(row.calls), totalMs: Number(row.total_ms), meanMs: Number(row.mean_ms), rows: Number(row.rows) }));
}

/* ------------------------------------------------------------------------------------------------
 * One measured step
 * ---------------------------------------------------------------------------------------------- */

export interface StepResult {
  readonly suite: string;
  readonly step: string;
  readonly targetRate: number;
  readonly achievedRate: number;
  readonly failedWrites: number;
  readonly behind: number;
  readonly clients: number;
  readonly writeLatency: LatencySummary;
  readonly commitToVisible: LatencySummary;
  readonly requestLatency: LatencySummary;
  readonly deliveriesPerSecond: number;
  readonly missedDeliveries: number;
  readonly bytesPerSecond: number;
  readonly cpu: Record<string, number>;
  readonly machineCpu: number;
  readonly serverRssMb: number;
  readonly serverHeapMb: number;
  readonly eventLoopP99Ms: number;
  readonly poolTotal: number;
  readonly poolMaxWaiting: number;
  readonly postgresRssMb: number;
  readonly dbConnections: Record<string, number>;
  readonly transactionsPerSecond: number;
  readonly tuplesWrittenPerSecond: number;
  readonly cacheHitRatio: number;
  readonly topStatements: Awaited<ReturnType<typeof topStatements>>;
  readonly errors: readonly string[];
}

async function report<T extends { t: string }>(children: readonly ChildProcess[]): Promise<T[]> {
  return Promise.all(
    children.map((child) => {
      const reply = next<T>(child, "report");
      child.send({ t: "report" });
      return reply;
    }),
  );
}

async function measure(world: World, suite: string, step: string, rate: number, options: { measureSeconds?: number } = {}): Promise<StepResult> {
  const perWriter = rate / world.writers.length;
  for (const writer of world.writers) writer.send({ t: "rate", rate: perWriter });
  await sleep(warmupSeconds * 1000);
  await report(world.writers);
  await report(world.clientWorkers);
  await serverMetrics(world);
  if (world.statements) await world.admin.query(`SELECT pg_stat_statements_reset()`);
  const pids = () => ({
    server: world.servers.map((server) => server.child.pid!),
    writers: world.writers.map((writer) => writer.pid!),
    clients: world.clientWorkers.map((worker) => worker.pid!),
  });
  const cpuBefore = cpuSnapshot(pids());
  const dbBefore = await dbCounters(world);
  const started = now();
  let peakRss = 0;
  let peakHeap = 0;
  let peakLoop = 0;
  let peakWaiting = 0;
  let peakPool = 0;
  let peakPostgresRss = 0;
  let peakActivity: Record<string, number> = {};
  const seconds = options.measureSeconds ?? measureSeconds;
  for (let second = 0; second < seconds; second++) {
    await sleep(1000);
    for (const metrics of await serverMetrics(world)) {
      peakRss = Math.max(peakRss, metrics.rss);
      peakHeap = Math.max(peakHeap, metrics.heapUsed);
      peakLoop = Math.max(peakLoop, metrics.eventLoopP99Ms);
      peakWaiting = Math.max(peakWaiting, metrics.pool.maxWaiting);
      peakPool = Math.max(peakPool, metrics.pool.total);
    }
    peakPostgresRss = Math.max(peakPostgresRss, postgresPids().reduce((sum, pid) => sum + processRss(pid), 0));
    const current = await activity(world);
    if (Object.values(current).reduce((sum, value) => sum + value, 0) > Object.values(peakActivity).reduce((sum, value) => sum + value, 0)) peakActivity = current;
  }
  for (const writer of world.writers) writer.send({ t: "rate", rate: 0 });
  const writeSeconds = (now() - started) / 1000;
  const cpu = cpuBetween(cpuBefore, cpuSnapshot(pids()));
  const dbAfter = await dbCounters(world);
  const statements = await topStatements(world);
  const writers = await report<WriterReport>(world.writers);
  // Let deliveries of the last writes arrive before counting them.
  await sleep(3000);
  const clients = await report<ClientReport>(world.clientWorkers);
  const writeLatency = new Histogram();
  const visible = new Histogram();
  const requests = new Histogram();
  for (const writer of writers) writeLatency.merge(writer.latency);
  for (const client of clients) {
    visible.merge(client.latency);
    requests.merge(client.requests);
  }
  const done = writers.reduce((sum, writer) => sum + writer.done, 0);
  const received = clients.reduce((sum, client) => sum + client.received, 0);
  const expected = clients.reduce((sum, client) => sum + client.expected, 0);
  const elapsed = writeSeconds;
  const blocks = dbAfter.blks_hit! - dbBefore.blks_hit! + (dbAfter.blks_read! - dbBefore.blks_read!);
  const result: StepResult = {
    suite,
    step,
    targetRate: rate,
    achievedRate: Math.round(done / elapsed),
    failedWrites: writers.reduce((sum, writer) => sum + writer.failed, 0),
    behind: writers.reduce((sum, writer) => sum + writer.behind, 0),
    clients: clients.reduce((sum, client) => sum + client.connected, 0),
    writeLatency: writeLatency.summary(),
    commitToVisible: visible.summary(),
    requestLatency: requests.summary(),
    deliveriesPerSecond: Math.round(received / elapsed),
    missedDeliveries: expected === 0 ? 0 : Math.max(0, Math.round(((expected - received) / expected) * 10000) / 100),
    bytesPerSecond: Math.round(clients.reduce((sum, client) => sum + client.bytes, 0) / elapsed),
    cpu: cpu.groups,
    machineCpu: cpu.machine,
    serverRssMb: Math.round(peakRss / 2 ** 20),
    serverHeapMb: Math.round(peakHeap / 2 ** 20),
    eventLoopP99Ms: Math.round(peakLoop * 10) / 10,
    poolTotal: peakPool,
    poolMaxWaiting: peakWaiting,
    postgresRssMb: Math.round(peakPostgresRss / 2 ** 20),
    dbConnections: peakActivity,
    transactionsPerSecond: Math.round((dbAfter.xact_commit! - dbBefore.xact_commit!) / elapsed),
    tuplesWrittenPerSecond: Math.round((dbAfter.tup_inserted! + dbAfter.tup_updated! + dbAfter.tup_deleted! - dbBefore.tup_inserted! - dbBefore.tup_updated! - dbBefore.tup_deleted!) / elapsed),
    cacheHitRatio: blocks === 0 ? 1 : Math.round(((dbAfter.blks_hit! - dbBefore.blks_hit!) / blocks) * 1000) / 1000,
    topStatements: statements,
    errors: clients.flatMap((client) => client.errors).slice(0, 5),
  };
  log(
    `${suite} ${step}: ${result.achievedRate}/${rate} writes/s, ${result.clients} clients, write p50 ${result.writeLatency.p50} ms, commit→visible p50/p95/p99 ${result.commitToVisible.p50}/${result.commitToVisible.p95}/${result.commitToVisible.p99} ms, ` +
      `${result.deliveriesPerSecond} deliveries/s, missed ${result.missedDeliveries}%, server CPU ${result.cpu.server}%, Postgres CPU ${result.cpu.postgres}%, machine ${result.machineCpu}%`,
  );
  return result;
}

/* ------------------------------------------------------------------------------------------------
 * Suites
 * ---------------------------------------------------------------------------------------------- */

const results: StepResult[] = [];
const extra: Record<string, unknown> = {};

async function withWorld(fn: (world: World) => Promise<void>) {
  const database = await prepareDatabase(PG!, dataset, log);
  if (database.seeded) extra.seeded = database.seeded;
  extra.databaseSizeMb = Math.round(database.sizeBytes / 2 ** 20);
  const admin = new pg.Client({ connectionString: database.url });
  await admin.connect();
  const statements = (await admin.query(`SELECT 1 FROM pg_extension WHERE extname = 'pg_stat_statements'`)).rowCount === 1 || (await admin.query(`CREATE EXTENSION IF NOT EXISTS pg_stat_statements`).then(() => true, () => false));
  const servers = await startServers(database.url);
  const world: World = { database, servers, writers: [], clientWorkers: [], admin, statements };
  try {
    world.writers = await startWriters(database.url, Number(process.env.WRITERS ?? 2));
    relayStamps(world);
    await fn(world);
  } finally {
    await stopAll(world.clientWorkers);
    await stopAll(world.writers);
    await stopAll(world.servers.map((server) => server.child));
    await admin.end();
    if (process.env.KEEP_DB !== "1") await database.drop();
  }
}

const baseClients = Number(process.env.BASE_CLIENTS ?? 1000);
const fixedRate = Number(process.env.RATE ?? 300);

const SUITES: Record<string, () => Promise<void>> = {
  /** Write rate sweep with `BASE_CLIENTS` WebSocket clients, until the writes or deliveries can't keep up. */
  rate: () =>
    withWorld(async (world) => {
      await addClients(world, baseClients, "ws", 2500);
      for (const rate of list("RATES", [50, 150, 300, 600, 1000, 1500, 2000, 3000])) {
        const result = await measure(world, "rate", `${rate}/s`, rate);
        results.push(result);
        if (result.achievedRate < rate * 0.9 || result.commitToVisible.p50 > 2000 || result.missedDeliveries > 10) {
          log(`saturated at ${rate} writes/s`);
          break;
        }
      }
    }),
  /** Connected WebSocket clients sweep at `RATE` writes/s. */
  clients: () =>
    withWorld(async (world) => {
      let connected = 0;
      for (const target of list("CLIENTS", [100, 1000, 2500, 5000, 10_000])) {
        await addClients(world, target - connected, "ws", 2500);
        connected = target;
        results.push(await measure(world, "clients", `${target} ws`, fixedRate));
      }
    }),
  /** HTTP polling clients sweep (every `POLL_MS`) at `RATE` writes/s. */
  poll: () =>
    withWorld(async (world) => {
      let connected = 0;
      for (const target of list("POLL_CLIENTS", [100, 1000, 2500, 5000])) {
        await addClients(world, target - connected, "poll", 1000);
        connected = target;
        results.push(await measure(world, "poll", `${target} polling every ${Number(process.env.POLL_MS ?? 5000) / 1000} s`, fixedRate));
      }
    }),
  /** Cold-start storms: N clients run a full bootstrap at once, while `RATE` writes/s continue. */
  bootstrap: () =>
    withWorld(async (world) => {
      for (const writer of world.writers) writer.send({ t: "rate", rate: fixedRate / world.writers.length });
      for (const storm of list("STORMS", [1, 10, 100, 500, 1000])) {
        const perWorker = Math.min(250, storm);
        const children: ChildProcess[] = [];
        const ready: Promise<unknown>[] = [];
        for (let first = 0; first < storm; first += perWorker) {
          const viewers = Array.from({ length: Math.min(perWorker, storm - first) }, () => nextViewer++ % dataset.users);
          const server = world.servers[children.length % world.servers.length]!;
          const child = spawn("./clients.ts", { BASE: `http://127.0.0.1:${server.port}`, VIEWERS: JSON.stringify(viewers), DATASET: JSON.stringify(dataset), MODE: "bootstrap" });
          children.push(child);
          ready.push(next(child, "ready"));
        }
        await Promise.all(ready);
        const before = cpuSnapshot({ server: world.servers.map((server) => server.child.pid!) });
        const started = now();
        let peakRss = 0;
        const sampler = setInterval(() => {
          for (const server of world.servers) peakRss = Math.max(peakRss, processRss(server.child.pid!));
        }, 100);
        const finished = children.map((child) => next<{ t: string; ms: number }>(child, "bootstrapped"));
        for (const child of children) child.send({ t: "go" });
        await Promise.all(finished);
        const ms = now() - started;
        clearInterval(sampler);
        const cpu = cpuBetween(before, cpuSnapshot({ server: world.servers.map((server) => server.child.pid!) }));
        const reports = await report<ClientReport>(children);
        await stopAll(children);
        const requests = new Histogram();
        for (const client of reports) requests.merge(client.requests);
        const rows = reports.reduce((sum, client) => sum + client.rows, 0);
        const bytes = reports.reduce((sum, client) => sum + client.bytes, 0);
        const storms = (extra.storms ??= []) as unknown[];
        const entry = {
          clients: storm,
          failed: reports.reduce((sum, client) => sum + client.failed, 0),
          allDoneMs: Math.round(ms),
          perClient: requests.summary(),
          rowsPerClient: Math.round(rows / storm),
          mbPerClient: Math.round((bytes / storm / 2 ** 20) * 100) / 100,
          rowsPerSecond: Math.round(rows / (ms / 1000)),
          serverCpu: cpu.groups.server,
          postgresCpu: cpu.groups.postgres,
          machineCpu: cpu.machine,
          serverPeakRssMb: Math.round(peakRss / 2 ** 20),
          errors: reports.flatMap((client) => client.errors).slice(0, 3),
        };
        storms.push(entry);
        log(`bootstrap storm ${storm}: all done in ${entry.allDoneMs} ms, per client p50/p99 ${entry.perClient.p50}/${entry.perClient.p99} ms, ${entry.rowsPerClient} rows each, ${entry.rowsPerSecond} rows/s, server CPU ${entry.serverCpu}%, peak RSS ${entry.serverPeakRssMb} MB`);
        await sleep(2000);
      }
      for (const writer of world.writers) writer.send({ t: "rate", rate: 0 });
    }),
  /** Real clients (createDatabaseClient, live) next to simulated ones: both measure commit → visible. */
  full: () =>
    withWorld(async (world) => {
      const simulated = await addClients(world, baseClients, "ws", 2500);
      const full = await addClients(world, Number(process.env.FULL_CLIENTS ?? 20), "full", 10);
      const result = await measure(world, "full", `${baseClients} simulated + real`, fixedRate);
      results.push(result);
      // `measure` merged both kinds; measure again and split them.
      for (const writer of world.writers) writer.send({ t: "rate", rate: fixedRate / world.writers.length });
      await sleep(warmupSeconds * 1000);
      await report(world.clientWorkers);
      await sleep(measureSeconds * 1000);
      for (const writer of world.writers) writer.send({ t: "rate", rate: 0 });
      await sleep(3000);
      const split = async (children: ChildProcess[]) => {
        const histogram = new Histogram();
        for (const client of await report<ClientReport>(children)) histogram.merge(client.latency);
        return histogram.summary();
      };
      extra.realVsSimulated = { simulated: await split(simulated), real: await split(full) };
      log(`real vs simulated commit→visible: ${JSON.stringify(extra.realVsSimulated)}`);
    }),
};

async function main() {
  const hardware = {
    cpu: cpus()[0]?.model,
    cores: cpus().length,
    memoryGb: Math.round(totalmem() / 2 ** 30),
    node: process.version,
    postgres: await (async () => {
      const admin = new pg.Client({ connectionString: PG });
      await admin.connect();
      const version = (await admin.query(`SHOW server_version`)).rows[0].server_version as string;
      const settings = (await admin.query(`SELECT name, setting, unit FROM pg_settings WHERE name IN ('shared_buffers', 'work_mem', 'max_connections', 'synchronous_commit', 'max_wal_size', 'effective_cache_size', 'random_page_cost', 'fsync', 'wal_buffers', 'maintenance_work_mem', 'checkpoint_timeout')`)).rows;
      await admin.end();
      return { version, settings: Object.fromEntries(settings.map((row) => [row.name, `${row.setting}${row.unit ? ` ${row.unit}` : ""}`])) };
    })(),
  };
  log(`dataset ${datasetName}: ${JSON.stringify(dataset)}, ${rowCount(dataset).total.toLocaleString()} rows, ~${rowsPerViewer(dataset).toLocaleString()} rows per viewer; ${hardware.cores} cores, ${hardware.memoryGb} GB`);
  for (const suite of suites) {
    const run = SUITES[suite];
    if (!run) throw new Error(`Unknown suite "${suite}"`);
    log(`suite ${suite}`);
    await run();
  }
  const file = `${RESULTS}${new Date().toISOString().replace(/[:.]/g, "-")}-${label}-${datasetLabel}.json`;
  writeFileSync(file, JSON.stringify({ label, dataset: { name: datasetName, ...dataset, rows: rowCount(dataset), rowsPerViewer: rowsPerViewer(dataset) }, hardware, settings: { warmupSeconds, measureSeconds, instances, writers: Number(process.env.WRITERS ?? 2), pollMs: Number(process.env.POLL_MS ?? 5000) }, results, ...extra }, null, 2));
  log(`results: ${file}`);
  process.exit(0);
}

await main();
