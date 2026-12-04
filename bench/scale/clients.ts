import WebSocket from "ws";
import { clientHeaders, PROTOCOL_VERSION } from "@clientdb/core";
import { scaleSchema } from "./app";
import { teamsOf, userId, type Dataset } from "./dataset";
import { Histogram, now } from "./histogram";
import { rowKeys, type ClientReport, type Stamp } from "./messages";

/**
 * A worker process of simulated clients that speak the wire protocol without a replica: they parse every packet
 * and look for write keys, but keep no rows. `ws` clients do what a real client with a local cache does on
 * startup (an HTTP bootstrap, here `load=lazy` for the position and groups, then the WebSocket `hello` from that
 * position); `poll` clients pull over HTTP every `POLL_MS`; `bootstrap` clients each run one full NDJSON
 * bootstrap at once (a cold-start storm).
 */
const base = process.env.BASE!;
const mode = process.env.MODE as "ws" | "poll" | "bootstrap";
const dataset = JSON.parse(process.env.DATASET!) as Dataset;
const viewers = JSON.parse(process.env.VIEWERS!) as number[];
const pollMs = Number(process.env.POLL_MS ?? 2000);
const rampPerSecond = Number(process.env.RAMP ?? 500);

interface SimulatedClient {
  readonly viewer: number;
  readonly clientId: string;
  readonly teams: readonly number[];
  since: string;
  tokens: string[];
  planHash: string | null;
  connected: boolean;
  /** Keys received in this and the previous half minute (a key is counted once per client). */
  seen: Set<string>;
  seenBefore: Set<string>;
}

const clients: SimulatedClient[] = [];
const stampTimes = new Map<string, number>();
const waiting = new Map<string, number[]>();
/** Connected clients per team: how many deliveries a write to the team should make here. */
const audience = new Map<number, number>();
let latency = new Histogram();
let requests = new Histogram();
let messages = 0;
let bytes = 0;
let received = 0;
let expected = 0;
let failed = 0;
let rows = 0;
let errors: string[] = [];

function note(error: unknown) {
  if (errors.length < 5) errors.push(error instanceof Error ? error.message : String(error));
}

function receive(client: SimulatedClient, key: string, at: number) {
  if (client.seen.has(key) || client.seenBefore.has(key)) return;
  client.seen.add(key);
  received++;
  const committed = stampTimes.get(key);
  if (committed !== undefined) latency.record(at - committed);
  else {
    const list = waiting.get(key);
    if (list) list.push(at);
    else waiting.set(key, [at]);
  }
}

function receiveActions(client: SimulatedClient, actions: readonly { type: string; row?: readonly unknown[] }[], at: number) {
  for (const action of actions) {
    if (action.type !== "upsert" || !action.row) continue;
    for (const key of rowKeys(action.row)) receive(client, key, at);
  }
}

function connected(client: SimulatedClient) {
  if (client.connected) return;
  client.connected = true;
  for (const team of client.teams) audience.set(team, (audience.get(team) ?? 0) + 1);
}

function disconnected(client: SimulatedClient) {
  if (!client.connected) return;
  client.connected = false;
  for (const team of client.teams) audience.set(team, (audience.get(team) ?? 0) - 1);
}

/** Reads an NDJSON response line by line. */
async function* lines(response: Response): AsyncGenerator<string> {
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    bytes += value.byteLength;
    buffer += decoder.decode(value, { stream: true });
    let newline = buffer.indexOf("\n");
    while (newline !== -1) {
      yield buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      newline = buffer.indexOf("\n");
    }
  }
  if (buffer) yield buffer;
}

const headers = (client: SimulatedClient) => ({ authorization: `Bearer ${userId(client.viewer)}`, "content-type": "application/json", ...clientHeaders({ schema: scaleSchema.id, clientId: client.clientId, planHash: client.planHash }) });

async function bootstrap(client: SimulatedClient, lazy: boolean) {
  const started = now();
  const response = await fetch(`${base}/api/sync/bootstrap${lazy ? "?load=lazy" : ""}`, { headers: headers(client) });
  if (!response.ok) throw new Error(`bootstrap: ${response.status} ${await response.text()}`);
  for await (const line of lines(response)) {
    const message = JSON.parse(line) as { type: string; syncId?: string; tokens?: string[]; planHash?: string; rows?: unknown[] };
    if (message.type === "meta") {
      client.since = message.syncId!;
      client.tokens = message.tokens!;
      client.planHash = message.planHash!;
    } else if (message.type === "rows") rows += message.rows!.length;
  }
  requests.record(now() - started);
}

function openSocket(client: SimulatedClient) {
  const socket = new WebSocket(`${base.replace(/^http/, "ws")}/api/sync/live?token=${userId(client.viewer)}`, { perMessageDeflate: false });
  socket.on("open", () => {
    socket.send(JSON.stringify({ type: "hello", protocol: PROTOCOL_VERSION, schema: scaleSchema.id, clientId: client.clientId, sinceSyncId: client.since, knownTokens: client.tokens, planHash: client.planHash }));
  });
  socket.on("message", (data: Buffer) => {
    const at = now();
    messages++;
    bytes += data.length;
    const message = JSON.parse(data.toString()) as { type: string; packet?: { syncId: string | null; actions: { type: string; row?: unknown[] }[] } };
    if (message.type === "hello") connected(client);
    if (message.type !== "packet") return;
    receiveActions(client, message.packet!.actions, at);
    if (message.packet!.syncId) client.since = message.packet!.syncId;
  });
  socket.on("close", () => {
    if (client.connected) note(new Error("socket closed by the server"));
    disconnected(client);
  });
  socket.on("error", (error) => {
    failed++;
    note(error);
  });
}

async function poll(client: SimulatedClient) {
  const started = now();
  const response = await fetch(`${base}/api/sync/pull`, {
    method: "POST",
    headers: headers(client),
    body: JSON.stringify({ sinceSyncId: client.since, knownTokens: client.tokens }),
  });
  if (!response.ok) throw new Error(`pull: ${response.status}`);
  for await (const line of lines(response)) {
    const at = now();
    const message = JSON.parse(line) as { type: string; syncId?: string; actions?: { type: string; add?: string[]; remove?: string[]; row?: unknown[] }[] };
    if (message.type === "actions") {
      for (const action of message.actions!) {
        if (action.type !== "tokens") continue;
        client.tokens = [...client.tokens.filter((token) => !action.remove!.includes(token)), ...action.add!];
      }
      receiveActions(client, message.actions!, at);
    }
    else if (message.type === "end") client.since = message.syncId!;
  }
  messages++;
  requests.record(now() - started);
}

async function startClient(client: SimulatedClient) {
  if (mode === "bootstrap") {
    await bootstrap(client, false);
    return;
  }
  await bootstrap(client, true);
  if (mode === "ws") {
    openSocket(client);
    return;
  }
  connected(client);
  const loop = async () => {
    try {
      await poll(client);
    } catch (error) {
      failed++;
      note(error);
    }
    setTimeout(loop, pollMs);
  };
  setTimeout(loop, Math.random() * pollMs);
}

async function start() {
  for (const viewer of viewers) {
    clients.push({ viewer, clientId: `bench-${viewer}-${process.pid}-${clients.length}`, teams: teamsOf(dataset, viewer), since: "0", tokens: [], planHash: null, connected: false, seen: new Set(), seenBefore: new Set() });
  }
  if (mode === "bootstrap") {
    process.send?.({ t: "ready" });
    await new Promise<void>((resolve) => process.once("message", () => resolve()));
    const started = now();
    await Promise.all(
      clients.map((client) =>
        startClient(client).catch((error) => {
          failed++;
          note(error);
        }),
      ),
    );
    process.send?.({ t: "bootstrapped", ms: now() - started });
    return;
  }
  // Ramp up at `RAMP` connections per second, a few at a time.
  const step = Math.max(1, Math.round(rampPerSecond / 50));
  for (let index = 0; index < clients.length; index += step) {
    await Promise.all(
      clients.slice(index, index + step).map((client) =>
        startClient(client).catch((error) => {
          failed++;
          note(error);
        }),
      ),
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  process.send?.({ t: "started" });
}

setInterval(() => {
  const old = now() - 60_000;
  for (const [key, at] of stampTimes) {
    if (at >= old) break;
    stampTimes.delete(key);
  }
  for (const client of clients) {
    client.seenBefore = client.seen;
    client.seen = new Set();
  }
}, 30_000).unref();

process.on("message", (message: { t: string; stamps?: Stamp[] }) => {
  if (message.t === "stamps") {
    for (const stamp of message.stamps!) {
      stampTimes.set(stamp.key, stamp.at);
      // Pulls compact superseded updates of a row, so only sockets must receive every write.
      if (stamp.team !== undefined && mode === "ws") expected += audience.get(stamp.team) ?? 0;
      const early = waiting.get(stamp.key);
      if (early) {
        for (const at of early) latency.record(at - stamp.at);
        waiting.delete(stamp.key);
      }
    }
  } else if (message.t === "report") {
    const report: ClientReport = {
      t: "report",
      connected: clients.filter((client) => client.connected).length,
      failed,
      messages,
      bytes,
      received,
      expected,
      latency: latency.serialize(),
      requests: requests.serialize(),
      rows,
      errors,
    };
    process.send?.(report);
    latency = new Histogram();
    requests = new Histogram();
    messages = 0;
    bytes = 0;
    received = 0;
    expected = 0;
    failed = 0;
    rows = 0;
    errors = [];
  } else if (message.t === "stop") {
    process.exit(0);
  }
});

void start();
