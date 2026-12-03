import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { monitorEventLoopDelay } from "node:perf_hooks";
import pg from "pg";
import { createEngine, createSyncServer, MemorySnapshotStore, requestToken } from "@clientdb/server";
import { scalePermissions } from "./app";

/**
 * One sync server process: the engine on the benchmark database and `createSyncServer` on a Node HTTP server
 * (HTTP endpoints and WebSockets). Sessions are the viewer id passed as the token: the benchmark measures sync,
 * not authentication. `GET /bench/metrics` reports this process's CPU, memory, event loop and pool.
 */
const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL is required");
const poolMax = Number(process.env.POOL_MAX ?? 20);

const pool = new pg.Pool({ connectionString: url, max: poolMax });
// `SNAPSHOTS=1`: bootstraps read per-group chunks cached in this process (`MemorySnapshotStore`).
const engine = createEngine({ permissions: scalePermissions, database: pool, ...(process.env.SNAPSHOTS === "1" ? { snapshotStore: new MemorySnapshotStore() } : {}) });
const sync = createSyncServer(engine, {
  session: (request) => {
    const viewer = requestToken(request);
    return viewer ? { viewer } : null;
  },
  warnUntracked: false,
});

const loop = monitorEventLoopDelay({ resolution: 5 });
loop.enable();
let maxWaiting = 0;
setInterval(() => {
  if (pool.waitingCount > maxWaiting) maxWaiting = pool.waitingCount;
}, 20).unref();

const server = createServer((request, response) => {
  if (request.url === "/bench/metrics") {
    const memory = process.memoryUsage();
    const cpu = process.cpuUsage();
    const body = {
      cpuMicros: cpu.user + cpu.system,
      rss: memory.rss,
      heapUsed: memory.heapUsed,
      eventLoopP99Ms: loop.percentile(99) / 1e6,
      eventLoopMaxMs: loop.max / 1e6,
      pool: { total: pool.totalCount, idle: pool.idleCount, waiting: pool.waitingCount, maxWaiting },
      connections: (engine as unknown as { connections: Set<unknown> }).connections.size,
    };
    loop.reset();
    maxWaiting = 0;
    response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(body));
    return;
  }
  sync.middleware(request, response);
});
sync.attachWebSocket(server);
server.maxConnections = 100_000;
server.keepAliveTimeout = 60_000;

server.listen(Number(process.env.PORT ?? 0), "127.0.0.1", () => {
  process.send?.({ t: "listening", port: (server.address() as AddressInfo).port });
});

process.on("message", async (message: { t: string }) => {
  if (message.t !== "stop") return;
  await sync.close();
  server.close();
  await pool.end();
  process.exit(0);
});
