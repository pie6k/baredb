import { PROTOCOL_VERSION, type ServerMessage, type StreamMessage, type SyncAction, type SyncPacket, type WireTx } from "@clientdb/core";
import type { AnySchema } from "@clientdb/schema";
import { createClient, type ClientDb, type ClientOptions } from "./client";
import type { ReactiveAtom } from "./reactivity";
import type { ClientStorage } from "./storage";
import type { ModelsOption } from "./types";

export type SyncStatus = "idle" | "loading" | "bootstrapping" | "connecting" | "online" | "offline" | "outdated" | "closed";

export interface TabLocks {
  request(name: string, callback: () => Promise<void>): Promise<unknown>;
}

export interface MultiTabOptions {
  /** Channel and lock name; use one per (user, tenant). */
  readonly name: string;
  readonly locks?: TabLocks;
  readonly BroadcastChannel?: typeof globalThis.BroadcastChannel;
}

export interface SyncClientOptions<S extends AnySchema, M extends ModelsOption<S>> extends Omit<ClientOptions<S, M>, "transport" | "loader"> {
  /**
   * HTTP base of the sync server: absolute (`https://api.example.com/sync`) or relative to the page
   * (`/api/sync`, resolved against `location.href`). Default `"/api/sync"`.
   */
  readonly url?: string;
  /** Credentials: sent as `Authorization: Bearer …` over HTTP and as `?token=` on the WebSocket. */
  readonly auth?: () => Promise<string | null> | string | null;
  readonly WebSocket?: typeof globalThis.WebSocket;
  readonly fetch?: typeof globalThis.fetch;
  readonly reconnect?: { readonly minDelayMs?: number; readonly maxDelayMs?: number };
  /** Persistent local storage (IndexedDB). With stored data the client starts offline-first and resumes. */
  readonly storage?: ClientStorage;
  /** Share one connection between tabs: a leader (elected with Web Locks) owns the connection; needs `storage`. */
  readonly multiTab?: MultiTabOptions;
  /**
   * Realtime WebSocket channel (default true). With `false` the client is socket-free: it syncs over HTTP
   * (`POST …/pull`, which also pushes pending writes) on load, on focus, on an interval and after writes.
   */
  readonly realtime?: boolean;
  /** Pull right after start (default true). */
  readonly syncOnLoad?: boolean;
  /** Pull when the window regains focus, becomes visible or comes back online (default: `!realtime`). */
  readonly syncOnFocus?: boolean;
  /** Pull every N ms (default off). */
  readonly syncIntervalMs?: number;
  /** In socket-free mode, sync right after local writes (default true). */
  readonly pushOnWrite?: boolean;
  /** Where focus/visibility/online events come from (default `window`); tests pass an EventTarget. */
  readonly focusTarget?: EventTarget;
  /** Network and storage errors (the client keeps running and retries); status shows `offline`. */
  readonly onError?: (error: Error) => void;
}

export interface SyncClient<S extends AnySchema, M> {
  readonly db: ClientDb<S, M>;
  /** Resolves when critical models (or everything) are usable, from local storage or the network. */
  ready(level?: "critical" | "all"): Promise<void>;
  readonly status: SyncStatus;
  /** `leader` owns the connection; `follower` tabs relay through it. Single-tab clients are leaders. */
  readonly role: "leader" | "follower";
  /**
   * Pushes pending writes and pulls everything since the last sync over HTTP (one round trip). Concurrent
   * calls coalesce. Works with or without the realtime channel; follower tabs ask the leader.
   */
  sync(): Promise<void>;
  /** Drops the socket and reconnects immediately. */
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
  constructor(
    readonly serverHash: string,
    readonly clientHash: string,
  ) {
    super(`Schema mismatch: server ${serverHash}, client ${clientHash}; reload the app`);
  }
}

/** Splits a streamed response body into JSON lines. */
async function* ndjson(body: ReadableStream<Uint8Array>): AsyncGenerator<StreamMessage> {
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
      if (line) yield JSON.parse(line) as StreamMessage;
    }
  }
  if (buffer.trim()) yield JSON.parse(buffer) as StreamMessage;
}

/** Messages between tabs. */
type TabMessage =
  | { readonly t: "packet"; readonly packet: SyncPacket }
  | { readonly t: "outbox" }
  | { readonly t: "status"; readonly status: SyncStatus }
  | { readonly t: "sync"; readonly id: string }
  | { readonly t: "synced"; readonly id: string };

/* ------------------------------------------------------------------------------------------------
 * HTTP transport
 * ---------------------------------------------------------------------------------------------- */

const DEFAULT_SYNC_URL = "/api/sync";

/** Absolute base URL (no trailing slash); relative URLs resolve against the page's `location`. */
function resolveSyncUrl(url: string = DEFAULT_SYNC_URL, base: string | undefined = (globalThis as { location?: { href?: string } }).location?.href): string {
  let resolved: URL;
  try {
    resolved = new URL(url, base);
  } catch {
    throw new Error(
      base
        ? `createSyncClient: invalid url "${url}"`
        : `createSyncClient: url "${url}" is relative and there is no page location to resolve it against; pass an absolute URL (e.g. "https://app.example.com${url.startsWith("/") ? url : `/${url}`}")`,
    );
  }
  return resolved.href.replace(/\/$/, "");
}

class HttpTransport {
  private readonly doFetch: typeof fetch;
  private readonly base: string;

  constructor(
    private readonly options: Pick<SyncClientOptions<AnySchema, {}>, "url" | "auth" | "fetch">,
    private readonly schemaHash: string,
  ) {
    this.doFetch = options.fetch ?? globalThis.fetch.bind(globalThis);
    this.base = resolveSyncUrl(options.url);
  }

  private async request(path: string, params: Record<string, string> = {}) {
    const token = (await this.options.auth?.()) ?? null;
    const url = new URL(`${this.base}${path}`);
    for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
    return { url, headers: token ? { authorization: `Bearer ${token}` } : ({} as Record<string, string>), token };
  }

  /** WebSocket URL; browsers can't set WebSocket headers, so the token goes in the query string. */
  async liveUrl(): Promise<URL> {
    const { url, token } = await this.request("/live");
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    if (token) url.searchParams.set("token", token);
    return url;
  }

  private async stream(path: string, init: RequestInit, params?: Record<string, string>): Promise<AsyncGenerator<StreamMessage>> {
    const { url, headers } = await this.request(path, params);
    const res = await this.doFetch(url, { ...init, headers: { ...headers, ...(init.headers as Record<string, string> | undefined) } });
    if (res.status === 409) throw new SchemaOutdatedError("protocol", String(PROTOCOL_VERSION));
    if (!res.ok || !res.body) throw new Error(`${path} failed: ${res.status}`);
    return this.checked(ndjson(res.body));
  }

  private async *checked(messages: AsyncGenerator<StreamMessage>): AsyncGenerator<StreamMessage> {
    for await (const message of messages) {
      if (message.t === "meta" && (message.protocol !== PROTOCOL_VERSION || message.schemaHash !== this.schemaHash)) throw new SchemaOutdatedError(message.schemaHash, this.schemaHash);
      if (message.t === "error") throw new Error(`${message.code}: ${message.message}`);
      yield message;
    }
  }

  bootstrap(models?: readonly string[]) {
    return this.stream("/bootstrap", {}, models ? { models: models.join(",") } : undefined);
  }

  pull(body: object) {
    return this.stream("/pull", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ protocol: PROTOCOL_VERSION, ...body }) });
  }

  async partial(model: string, field: string | null, key: unknown): Promise<SyncAction[]> {
    const { url, headers } = await this.request("/partial", { model, ...(field ? { field } : {}), key: String(key ?? "") });
    const res = await this.doFetch(url, { headers });
    if (!res.ok) throw new Error(`partial load failed: ${res.status}`);
    return (await res.json()) as SyncAction[];
  }
}

/* ------------------------------------------------------------------------------------------------
 * Driver
 * ---------------------------------------------------------------------------------------------- */

/**
 * A client connected to a sync server: offline-first start from storage, streamed bootstrap (critical
 * models first), realtime WebSocket or socket-free HTTP pull/push, resend of the durable outbox, partial
 * loads, and multi-tab sharing (one leader owns the connection and persistence).
 */
export function createSyncClient<S extends AnySchema, const M extends ModelsOption<S> = {}>(options: SyncClientOptions<S, M>): SyncClient<S, M> {
  const realtime = options.realtime !== false;
  const storage = options.storage;
  if (options.multiTab && !storage) throw new Error("multiTab needs storage: tabs share the outbox through it");
  const http = new HttpTransport(options, options.schema.hash);
  const critical = new Deferred();
  const all = new Deferred();
  const closedSignal = new Deferred();
  const cleanups: (() => void)[] = [];
  const followerSyncs = new Map<string, () => void>();

  let status: SyncStatus = "idle";
  let statusAtom: ReactiveAtom | null = null;
  let role: "leader" | "follower" = options.multiTab ? "follower" : "leader";
  let closed = false;
  let offline = false;
  let socket: WebSocket | null = null;
  let attempt = 0;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let channel: BroadcastChannel | null = null;
  let syncing: Promise<void> | null = null;
  let syncAgain = false;
  let pushScheduled = false;
  /** Transactions sent on the current WebSocket connection. */
  const sentOnSocket = new Set<string>();
  /** Own unconfirmed transactions already written to the storage outbox. */
  const journaled = new Set<string>();

  const report = (error: unknown) => {
    if (error instanceof SchemaOutdatedError) setStatus("outdated");
    options.onError?.(error instanceof Error ? error : new Error(String(error)));
  };

  const db = createClient({
    ...options,
    transport: { send: () => onLocalTxs() },
    loader: async (model, field, key) => {
      const actions = await http.partial(model, field, key);
      db.view.receive({ syncId: null, actions });
    },
  } as ClientOptions<S, M>) as ClientDb<S, M>;
  const view = db.view;

  function setStatus(next: SyncStatus) {
    status = next;
    statusAtom?.changed();
    if (role === "leader") channel?.postMessage({ t: "status", status: next } satisfies TabMessage);
  }

  /** Everything not yet confirmed: this tab's outbox plus (multi-tab) other tabs' journaled transactions. */
  async function pendingTxs(): Promise<WireTx[]> {
    const own = view.unconfirmed();
    if (!storage || !options.multiTab) return own;
    const ids = new Set(own.map((tx) => tx.clientTxId));
    return [...own, ...(await storage.outbox()).filter((tx) => !ids.has(tx.clientTxId))];
  }

  /** Keeps the durable outbox in step with this tab's unconfirmed transactions. */
  async function journal() {
    if (!storage) return;
    const current = view.unconfirmed();
    const ids = new Set(current.map((tx) => tx.clientTxId));
    const added = current.filter((tx) => !journaled.has(tx.clientTxId));
    const removed = [...journaled].filter((id) => !ids.has(id));
    for (const tx of added) journaled.add(tx.clientTxId);
    for (const id of removed) journaled.delete(id);
    await storage.outboxPut(added);
    await storage.outboxDelete(removed);
  }

  /** New local transactions: journal them, then send (leader) or tell the leader (follower). */
  function onLocalTxs() {
    view.markAllSent();
    void journal()
      .then(() => {
        if (role === "follower") channel?.postMessage({ t: "outbox" } satisfies TabMessage);
        else void deliver();
      })
      .catch(report);
  }

  /** Leader: sends what the server hasn't seen on this connection (realtime) or pushes via pull. */
  async function deliver() {
    if (closed || role !== "leader") return;
    if (!realtime) return schedulePush();
    if (socket?.readyState !== 1) return;
    const txs = (await pendingTxs()).filter((tx) => !sentOnSocket.has(tx.clientTxId));
    if (!txs.length) return;
    for (const tx of txs) sentOnSocket.add(tx.clientTxId);
    socket.send(JSON.stringify({ t: "txs", txs }));
  }

  function onServerPacket(packet: SyncPacket) {
    view.receive(packet);
    channel?.postMessage({ t: "packet", packet } satisfies TabMessage);
    const settled = [...(packet.confirmed ?? []), ...(packet.rejected ?? []).map((r) => r.clientTxId)];
    if (settled.length && storage) void storage.outboxDelete(settled).catch(report);
    void journal().catch(report);
  }

  async function bootstrap(models?: readonly string[]) {
    setStatus("bootstrapping");
    const criticalModels = new Set(Object.values(options.schema.meta).filter((m) => m.load === "eager:critical").map((m) => m.name));
    let syncId: string | null = null;
    for await (const message of await http.bootstrap(models)) {
      if (message.t === "meta") {
        if (models) continue;
        syncId = message.syncId;
        view.receive({ syncId: null, actions: [{ type: "groups", add: message.groups, remove: [] }] });
      } else if (message.t === "rows") view.ingest(message.model, message.rows);
      else if (message.t === "done") {
        criticalModels.delete(message.model);
        if (criticalModels.size === 0) critical.resolve();
      } else if (message.t === "end") {
        critical.resolve();
        if (!models) view.receive({ syncId, actions: [] });
      }
    }
  }

  function schedulePush() {
    if (options.pushOnWrite === false || pushScheduled) return;
    pushScheduled = true;
    queueMicrotask(() => {
      pushScheduled = false;
      void sync().catch(report);
    });
  }

  async function pullOnce() {
    if (db.lastSyncId === null) return bootstrap();
    const txs = await pendingTxs();
    const own = view.clientId;
    for await (const message of await http.pull({
      clientId: own,
      since: db.lastSyncId,
      knownGroups: [...db.groups],
      clientIds: [...new Set(txs.map((tx) => tx.clientId).filter((id) => id !== own))],
      pending: txs.map((tx) => tx.clientTxId),
      txs,
    })) {
      if (message.t === "actions") onServerPacket({ syncId: null, actions: message.actions });
      else if (message.t === "end") onServerPacket({ syncId: message.syncId ?? null, actions: [], confirmed: message.confirmed ?? [], rejected: message.rejected ?? [] });
      else if (message.t === "reset") {
        // The server's log is behind our position (e.g. a database restore): start over.
        await bootstrap();
      }
    }
  }

  async function sync(): Promise<void> {
    if (closed) return;
    if (role === "follower" && channel) {
      const id = Math.random().toString(36).slice(2);
      const done = new Promise<void>((resolve) => followerSyncs.set(id, resolve));
      channel.postMessage({ t: "sync", id } satisfies TabMessage);
      return done;
    }
    if (syncing) {
      syncAgain = true;
      return syncing;
    }
    syncing = (async () => {
      try {
        await pullOnce();
        if (!realtime || status !== "online") setStatus("online");
        all.resolve();
      } catch (error) {
        if (!(error instanceof SchemaOutdatedError) && !realtime) setStatus("offline");
        throw error;
      }
    })().finally(() => {
      syncing = null;
      if (syncAgain) {
        syncAgain = false;
        void sync().catch(report);
      }
    });
    return syncing;
  }

  function installTriggers() {
    const target = options.focusTarget ?? (typeof window !== "undefined" ? (window as unknown as EventTarget) : undefined);
    if ((options.syncOnFocus ?? !realtime) && target) {
      const onFocus = () => void sync().catch(report);
      const onVisible = () => {
        if (typeof document === "undefined" || document.visibilityState === "visible") onFocus();
      };
      for (const event of ["focus", "online"]) target.addEventListener(event, onFocus);
      target.addEventListener("visibilitychange", onVisible);
      cleanups.push(() => {
        for (const event of ["focus", "online"]) target.removeEventListener(event, onFocus);
        target.removeEventListener("visibilitychange", onVisible);
      });
    }
    if (options.syncIntervalMs) {
      const timer = setInterval(() => void sync().catch(report), options.syncIntervalMs);
      cleanups.push(() => clearInterval(timer));
    }
  }

  async function open() {
    if (closed || offline || role !== "leader") return;
    setStatus("connecting");
    const WS = options.WebSocket ?? globalThis.WebSocket;
    const ws = new WS(await http.liveUrl());
    socket = ws;
    ws.onopen = () => {
      attempt = 0;
      sentOnSocket.clear();
      void pendingTxs().then((txs) => {
        if (socket !== ws) return;
        const own = view.clientId;
        ws.send(JSON.stringify({ t: "hello", protocol: PROTOCOL_VERSION, clientId: own, since: db.lastSyncId, knownGroups: [...db.groups], clientIds: [...new Set(txs.map((tx) => tx.clientId).filter((id) => id !== own))] }));
        if (txs.length) {
          for (const tx of txs) sentOnSocket.add(tx.clientTxId);
          ws.send(JSON.stringify({ t: "txs", txs }));
        }
        setStatus("online");
        all.resolve();
      }, report);
    };
    ws.onmessage = (event) => {
      const message = JSON.parse(String(event.data)) as ServerMessage;
      if (message.t === "packet") onServerPacket(message.packet);
      else if (message.code === "ProtocolMismatch") report(new SchemaOutdatedError("protocol", String(PROTOCOL_VERSION)));
      else report(new Error(`${message.code}: ${message.message}`));
    };
    ws.onclose = () => {
      if (socket === ws) socket = null;
      if (closed || status === "outdated") return;
      setStatus("offline");
      if (offline) return;
      const min = options.reconnect?.minDelayMs ?? 250;
      const max = options.reconnect?.maxDelayMs ?? 10_000;
      const delay = Math.min(max, min * 2 ** attempt++) * (0.5 + Math.random() / 2);
      reconnectTimer = setTimeout(() => void open().catch(report), delay);
    };
    ws.onerror = () => {};
  }

  let loadedFromStorage = false;

  /** Loads local data (offline-first), or bootstraps from the network when there is none. */
  async function loadData() {
    setStatus("loading");
    const state = (await storage?.load()) ?? null;
    if (state) {
      loadedFromStorage = true;
      view.restore({ rows: state.rows, groups: state.groups, syncId: state.syncId, outbox: state.outbox });
      for (const tx of state.outbox) journaled.add(tx.clientTxId);
      critical.resolve();
      if (state.staleModels.length) await bootstrap(state.staleModels).catch(report);
      all.resolve();
    } else {
      await bootstrap();
    }
  }

  async function startNetwork() {
    installTriggers();
    if (realtime) await open();
    else if (options.syncOnLoad !== false) await sync().catch(report);
    else all.resolve();
  }

  async function becomeLeader() {
    role = "leader";
    if (storage) {
      if (!loadedFromStorage || options.multiTab) await storage.writeAll(view.snapshot(), { syncId: db.lastSyncId, groups: [...db.groups] });
      cleanups.push(view.onPersist((delta) => void storage.write(delta).catch(report)));
    }
    await startNetwork();
  }

  cleanups.push(view.onOutboxChange(() => void journal().catch(report)));

  async function startMultiTab(multi: MultiTabOptions) {
    const BC = multi.BroadcastChannel ?? globalThis.BroadcastChannel;
    const locks = multi.locks ?? (globalThis.navigator as { locks?: TabLocks } | undefined)?.locks;
    if (!locks) throw new Error("multiTab needs Web Locks (navigator.locks) or an injected `locks`");
    channel = new BC(multi.name);
    const buffered: SyncPacket[] = [];
    let loaded = false;
    channel.onmessage = (event: MessageEvent<TabMessage>) => {
      const message = event.data;
      if (message.t === "packet" && role === "follower") {
        if (loaded) view.receive(message.packet);
        else buffered.push(message.packet);
      } else if (message.t === "outbox" && role === "leader") void deliver().catch(report);
      else if (message.t === "sync" && role === "leader") {
        void sync()
          .catch(report)
          .finally(() => channel?.postMessage({ t: "synced", id: message.id } satisfies TabMessage));
      } else if (message.t === "synced" && role === "follower") {
        followerSyncs.get(message.id)?.();
        followerSyncs.delete(message.id);
      } else if (message.t === "status" && role === "follower") {
        status = message.status;
        statusAtom?.changed();
        if (message.status === "online") all.resolve();
      }
    };
    await loadData();
    loaded = true;
    for (const packet of buffered.splice(0)) view.receive(packet);
    void locks.request(multi.name, async () => {
      if (closed) return;
      await becomeLeader();
      await closedSignal.promise;
    });
  }

  async function startSingle() {
    await loadData();
    await becomeLeader();
  }

  (options.multiTab ? startMultiTab(options.multiTab) : startSingle()).catch((error: Error) => {
    report(error);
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
    get role() {
      return role;
    },
    sync,
    reconnectNow() {
      offline = false;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      if (socket) socket.close();
      else void open().catch(report);
    },
    goOffline() {
      offline = true;
      socket?.close();
    },
    async close() {
      closed = true;
      for (const cleanup of cleanups.splice(0)) cleanup();
      if (reconnectTimer) clearTimeout(reconnectTimer);
      socket?.close();
      setStatus("closed");
      channel?.close();
      channel = null;
      closedSignal.resolve();
      await journal().catch(() => {});
      await storage?.close();
    },
  };
}

/** In-process `TabLocks` for tests and environments without Web Locks. */
export function createMemoryLocks(): TabLocks {
  const queues = new Map<string, Promise<unknown>>();
  return {
    request(name, callback) {
      const previous = queues.get(name) ?? Promise.resolve();
      const next = previous.then(() => callback()).catch(() => {});
      queues.set(name, next);
      return next;
    },
  };
}
