import { createDatabaseClient } from "@clientdb/client";
import { userId } from "./dataset";
import { Histogram, now } from "./histogram";
import { rowKeys, type ClientReport, type Stamp } from "./messages";
import { scaleSchema } from "./app";

/**
 * Real clients (`createDatabaseClient` with `live: true`, an in-memory replica), to check that the simulated
 * clients measure what an app sees: commit → the written value readable from the client's models. Each client
 * bootstraps every row its viewer may read.
 */
const base = process.env.BASE!;
const viewers = JSON.parse(process.env.VIEWERS!) as number[];

let latency = new Histogram();
let requests = new Histogram();
let received = 0;
let rows = 0;
let failed = 0;
let errors: string[] = [];
const stampTimes = new Map<string, number>();
const visibleAt = new Map<string, number[]>();

type Client = ReturnType<typeof createDatabaseClient<typeof scaleSchema>>;

/** A WebSocket that tells `onPacket` about each packet after the client applied it. */
function observedWebSocket(onPacket: (packet: { actions: { type: string; model?: string; id?: string; row?: unknown[] }[] }) => void): typeof globalThis.WebSocket {
  return class extends globalThis.WebSocket {
    override set onmessage(handler: ((event: MessageEvent) => void) | null) {
      super.onmessage = handler
        ? (event: MessageEvent) => {
            handler(event);
            const message = JSON.parse(String(event.data)) as { type: string; packet?: { actions: { type: string; row?: unknown[] }[] } };
            if (message.type === "packet") onPacket(message.packet!);
          }
        : null;
    }
    override get onmessage() {
      return super.onmessage;
    }
  };
}

function record(key: string, at: number) {
  received++;
  const committed = stampTimes.get(key);
  if (committed !== undefined) latency.record(at - committed);
  else visibleAt.set(key, [...(visibleAt.get(key) ?? []), at]);
}

async function start() {
  for (const viewer of viewers) {
    let client: Client | null = null;
    const seen = new Set<string>();
    const check = (model: string, id: string, key: string, attempts: number) => {
      const row = model === "issue" ? client!.issue.get(id) : model === "comment" ? client!.comment.get(id) : undefined;
      const text = row ? ("title" in row ? row.title : (row as { body: string }).body) : "";
      if (text.startsWith(key)) record(key, now());
      else if (attempts < 1000) setImmediate(() => check(model, id, key, attempts + 1));
    };
    const WebSocketClass = observedWebSocket((packet) => {
      for (const action of packet.actions) {
        if (action.type !== "upsert" || !action.row) continue;
        for (const key of rowKeys(action.row)) {
          if (seen.has(key)) continue;
          seen.add(key);
          check(action.model!, action.id!, key, 0);
        }
      }
    });
    const started = now();
    client = createDatabaseClient({ schema: scaleSchema, url: `${base}/api/sync`, live: true, token: () => userId(viewer), WebSocket: WebSocketClass, onError: (error) => errors.length < 5 && errors.push(error.message) });
    try {
      await client.$ready();
      requests.record(now() - started);
      rows += client.issue.all.length + client.comment.all.length + client.user.all.length + client.teamMember.all.length + client.team.all.length;
    } catch (error) {
      failed++;
      if (errors.length < 5) errors.push((error as Error).message);
    }
  }
  process.send?.({ t: "started" });
}

process.on("message", (message: { t: string; stamps?: Stamp[] }) => {
  if (message.t === "stamps") {
    for (const stamp of message.stamps!) {
      stampTimes.set(stamp.key, stamp.at);
      const early = visibleAt.get(stamp.key);
      if (early) {
        for (const at of early) latency.record(at - stamp.at);
        visibleAt.delete(stamp.key);
      }
    }
  } else if (message.t === "report") {
    const report: ClientReport = {
      t: "report",
      connected: viewers.length - failed,
      failed,
      messages: 0,
      bytes: 0,
      received,
      expected: 0,
      latency: latency.serialize(),
      requests: requests.serialize(),
      rows,
      errors,
    };
    process.send?.(report);
    latency = new Histogram();
    requests = new Histogram();
    received = 0;
    rows = 0;
    errors = [];
  } else if (message.t === "stop") {
    process.exit(0);
  }
});

void start();
