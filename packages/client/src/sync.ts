import type { AnySchema } from "@clientdb/schema";
import { createClient, type ClientDb, type ClientOptions } from "./client";
import type { SyncAction, SyncPacket, WireTx } from "./protocol";
import type { ReactiveAtom } from "./reactivity";
import type { ClientStorage } from "./storage";
import type { ModelsOption } from "./types";

export type SyncStatus = "idle" | "bootstrapping" | "connecting" | "online" | "offline" | "outdated" | "closed";

export interface SyncClientOptions<S extends AnySchema, M extends ModelsOption<S>> extends Omit<ClientOptions<S, M>, "transport" | "loader"> {
  /** HTTP base of the sync server, e.g. `https://api.example.com/sync`. */
  readonly url: string;
  /** Credentials, sent as the `token` query parameter (browsers can't set WebSocket headers). */
  readonly auth?: () => Promise<string | null> | string | null;
  readonly WebSocket?: typeof globalThis.WebSocket;
  readonly fetch?: typeof globalThis.fetch;
  readonly reconnect?: { readonly minDelayMs?: number; readonly maxDelayMs?: number };
  /** Persistent local storage (IndexedDB). With stored data the client starts offline-first and resumes. */
  readonly storage?: ClientStorage;
}

export interface SyncClient<S extends AnySchema, M> {
  readonly db: ClientDb<S, M>;
  /** Resolves when critical models (or everything) are usable, from local storage or the network. */
  ready(level?: "critical" | "all"): Promise<void>;
  readonly status: SyncStatus;
  /** Drops the socket and reconnects immediately (also used by tests to simulate network loss). */
  reconnectNow(): void;
  /** Simulates going offline until `reconnectNow()`. */
  goOffline(): void;
  close(): Promise<void>;
}

class Deferred {
  readonly promise: Promise<void>;
  resolve!: () => void;
  reject!: (error: Error) => void;
  constructor() {
    this.promise = new Promise((resolve, reject) => {
      this.resolve = resolve;
      this.reject = reject;
    });
    this.promise.catch(() => {});
  }
}

export class SchemaOutdatedError extends Error {
  constructor(readonly serverHash: string, readonly clientHash: string) {
    super(`Schema mismatch: server ${serverHash}, client ${clientHash}; reload the app`);
  }
}

/** Splits a streamed response body into JSON lines. */
async function* ndjson(body: ReadableStream<Uint8Array>): AsyncGenerator<unknown> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let newline: number;
    while ((newline = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      if (line) yield JSON.parse(line);
    }
  }
  if (buffer.trim()) yield JSON.parse(buffer);
}

/**
 * A client connected to a sync server: streamed bootstrap (critical models first), WebSocket live
 * channel with catch-up on reconnect, resend of unconfirmed transactions, partial loads over HTTP,
 * optional persistent storage.
 */
export function createSyncClient<S extends AnySchema, const M extends ModelsOption<S> = {}>(options: SyncClientOptions<S, M>): SyncClient<S, M> {
  const WS = options.WebSocket ?? globalThis.WebSocket;
  const doFetch = options.fetch ?? globalThis.fetch.bind(globalThis);
  let socket: WebSocket | null = null;
  let status: SyncStatus = "idle";
  let closed = false;
  let offline = false;
  let attempt = 0;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  const critical = new Deferred();
  const all = new Deferred();
  let statusAtom: ReactiveAtom | null = null;

  const withToken = async (path: string, params: Record<string, string> = {}) => {
    const token = (await options.auth?.()) ?? null;
    const url = new URL(`${options.url.replace(/\/$/, "")}${path}`);
    for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
    if (token) url.searchParams.set("token", token);
    return url;
  };

  const db = createClient({
    ...options,
    transport: {
      send: (txs: readonly WireTx[]) => {
        if (socket?.readyState === 1) socket.send(JSON.stringify({ t: "txs", txs }));
        void options.storage?.saveOutbox(db.core.unconfirmed());
      },
    },
    loader: async (model, field, key) => {
      const url = await withToken("/partial", { model, ...(field ? { field } : {}), key: String(key ?? "") });
      const res = await doFetch(url);
      if (!res.ok) throw new Error(`partial load failed: ${res.status}`);
      const actions = (await res.json()) as SyncAction[];
      db.receive({ syncId: null, actions });
    },
  } as ClientOptions<S, M>) as ClientDb<S, M>;

  const setStatus = (next: SyncStatus) => {
    status = next;
    statusAtom?.changed();
  };

  const receive = (packet: SyncPacket) => {
    db.receive(packet);
    void options.storage?.persistPacket(db.core, packet);
  };

  async function bootstrap() {
    setStatus("bootstrapping");
    const res = await doFetch(await withToken("/bootstrap"));
    if (!res.ok || !res.body) throw new Error(`bootstrap failed: ${res.status}`);
    let syncId: string | null = null;
    const criticalModels = new Set(Object.values(options.schema.meta).filter((m) => m.load === "eager:critical").map((m) => m.name));
    for await (const line of ndjson(res.body)) {
      const message = line as
        | { t: "meta"; syncId: string; groups: string[]; schemaHash: string }
        | { t: "rows"; model: string; rows: unknown[][] }
        | { t: "done"; model: string }
        | { t: "end" };
      if (message.t === "meta") {
        if (message.schemaHash !== options.schema.hash) {
          setStatus("outdated");
          throw new SchemaOutdatedError(message.schemaHash, options.schema.hash);
        }
        syncId = message.syncId;
        db.receive({ syncId: null, actions: [{ type: "groups", add: message.groups, remove: [] }] });
      } else if (message.t === "rows") {
        db.core.ingestWire(message.model, message.rows);
        await options.storage?.putRows(message.model, message.rows);
      } else if (message.t === "done") {
        criticalModels.delete(message.model);
        if (criticalModels.size === 0) critical.resolve();
      } else {
        critical.resolve();
        db.receive({ syncId, actions: [] });
        await options.storage?.saveMeta({ lastSyncId: syncId, groups: [...db.groups], schemaHash: options.schema.hash });
      }
    }
  }

  async function open() {
    if (closed || offline) return;
    setStatus("connecting");
    const url = await withToken("/live");
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    const ws = new WS(url);
    socket = ws;
    ws.onopen = () => {
      attempt = 0;
      ws.send(JSON.stringify({ t: "hello", clientId: db.clientId, since: db.lastSyncId, knownGroups: [...db.groups] }));
      const pending = db.core.unconfirmed();
      if (pending.length) ws.send(JSON.stringify({ t: "txs", txs: pending }));
      db.core.markAllSent();
      setStatus("online");
      all.resolve();
    };
    ws.onmessage = (event) => {
      const message = JSON.parse(String(event.data)) as { t: "packet"; packet: SyncPacket } | { t: "error"; code: string; message: string };
      if (message.t === "packet") receive(message.packet);
    };
    ws.onclose = () => {
      if (socket === ws) socket = null;
      if (closed) return;
      setStatus("offline");
      if (offline) return;
      const min = options.reconnect?.minDelayMs ?? 250;
      const max = options.reconnect?.maxDelayMs ?? 10_000;
      const delay = Math.min(max, min * 2 ** attempt++) * (0.5 + Math.random() / 2);
      reconnectTimer = setTimeout(() => void open(), delay);
    };
    ws.onerror = () => {};
  }

  async function start() {
    const hydrated = (await options.storage?.hydrate(db.core)) ?? false;
    if (hydrated) {
      critical.resolve();
      all.resolve();
    } else {
      await bootstrap();
    }
    await open();
  }

  start().catch((error: Error) => {
    critical.reject(error);
    all.reject(error);
  });

  return {
    db,
    ready: (level = "all") => (level === "critical" ? critical.promise : all.promise),
    get status() {
      (statusAtom ??= db.reactivity.atom("sync.status")).report();
      return status;
    },
    reconnectNow() {
      offline = false;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      if (socket) socket.close();
      else void open();
    },
    goOffline() {
      offline = true;
      socket?.close();
    },
    async close() {
      closed = true;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      socket?.close();
      setStatus("closed");
      await options.storage?.close();
    },
  };
}
