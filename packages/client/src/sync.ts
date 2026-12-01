import type { AnySchema } from "@clientdb/schema";
import { createClient, type ClientDb, type ClientOptions } from "./client";
import { PROTOCOL_VERSION } from "@clientdb/core";
import type { SyncAction, SyncPacket, WireTx } from "./protocol";
import type { ReactiveAtom } from "./reactivity";
import type { ClientStorage } from "./storage";
import type { ModelsOption } from "./types";

export type SyncStatus = "idle" | "bootstrapping" | "connecting" | "online" | "offline" | "outdated" | "closed";

/** `navigator.locks`-compatible subset: the callback holds the lock until its promise settles. */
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
  /** HTTP base of the sync server, e.g. `https://api.example.com/sync`. */
  readonly url: string;
  /** Credentials, sent as the `token` query parameter (browsers can't set WebSocket headers). */
  readonly auth?: () => Promise<string | null> | string | null;
  readonly WebSocket?: typeof globalThis.WebSocket;
  readonly fetch?: typeof globalThis.fetch;
  readonly reconnect?: { readonly minDelayMs?: number; readonly maxDelayMs?: number };
  /** Persistent local storage (IndexedDB). With stored data the client starts offline-first and resumes. */
  readonly storage?: ClientStorage;
  /** Share one connection between tabs: a leader (elected with Web Locks) owns the socket and storage writes. */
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

type TabMessage =
  | { readonly t: "packet"; readonly packet: SyncPacket }
  | { readonly t: "txs"; readonly txs: readonly WireTx[] }
  | { readonly t: "status"; readonly status: SyncStatus }
  | { readonly t: "sync"; readonly id: string }
  | { readonly t: "synced"; readonly id: string };

/**
 * A client connected to a sync server: streamed bootstrap (critical models first), WebSocket live
 * channel with catch-up on reconnect, resend of unconfirmed transactions, partial loads over HTTP,
 * optional persistent storage and multi-tab sharing.
 */
export function createSyncClient<S extends AnySchema, const M extends ModelsOption<S> = {}>(options: SyncClientOptions<S, M>): SyncClient<S, M> {
  const WS = options.WebSocket ?? globalThis.WebSocket;
  const doFetch = options.fetch ?? globalThis.fetch.bind(globalThis);
  let socket: WebSocket | null = null;
  let status: SyncStatus = "idle";
  let role: "leader" | "follower" = options.multiTab ? "follower" : "leader";
  let closed = false;
  let offline = false;
  let attempt = 0;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  const critical = new Deferred();
  const all = new Deferred();
  const closedSignal = new Deferred();
  let statusAtom: ReactiveAtom | null = null;
  let channel: BroadcastChannel | null = null;
  /** Leader only: follower transactions awaiting confirmation (persisted so they survive their tab). */
  const relay = new Map<string, WireTx>();
  const realtime = options.realtime !== false;
  const cleanups: (() => void)[] = [];
  const followerSyncs = new Map<string, () => void>();
  let syncing: Promise<void> | null = null;
  let syncAgain = false;
  let pushScheduled = false;

  const withToken = async (path: string, params: Record<string, string> = {}) => {
    const token = (await options.auth?.()) ?? null;
    const url = new URL(`${options.url.replace(/\/$/, "")}${path}`);
    for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
    // Browsers can't set WebSocket headers: the live channel carries the token in the query string.
    if (token && path === "/live") url.searchParams.set("token", token);
    return { url, headers: token ? { authorization: `Bearer ${token}` } : ({} as Record<string, string>) };
  };

  const setStatus = (next: SyncStatus) => {
    status = next;
    statusAtom?.changed();
    if (role === "leader") channel?.postMessage({ t: "status", status: next } satisfies TabMessage);
  };

  const sendToServer = (txs: readonly WireTx[]) => {
    if (txs.length && socket?.readyState === 1) socket.send(JSON.stringify({ t: "txs", txs }));
  };

  const db = createClient({
    ...options,
    transport: {
      send: (txs: readonly WireTx[]) => {
        if (role !== "leader") channel?.postMessage({ t: "txs", txs } satisfies TabMessage);
        else if (realtime) sendToServer(txs);
        else schedulePush();
      },
    },
    loader: async (model, field, key) => {
      const { url, headers } = await withToken("/partial", { model, ...(field ? { field } : {}), key: String(key ?? "") });
      const res = await doFetch(url, { headers });
      if (!res.ok) throw new Error(`partial load failed: ${res.status}`);
      const actions = (await res.json()) as SyncAction[];
      db.receive({ syncId: null, actions });
    },
  } as ClientOptions<S, M>) as ClientDb<S, M>;

  const persistRelay = () => void options.storage?.saveRelay([...relay.values()]);

  const onServerPacket = (packet: SyncPacket) => {
    db.receive(packet);
    channel?.postMessage({ t: "packet", packet } satisfies TabMessage);
    let changed = false;
    for (const id of packet.confirmed ?? []) changed = relay.delete(id) || changed;
    for (const rejection of packet.rejected ?? []) changed = relay.delete(rejection.clientTxId) || changed;
    if (changed) persistRelay();
  };

  async function bootstrap() {
    setStatus("bootstrapping");
    const boot = await withToken("/bootstrap");
    const res = await doFetch(boot.url, { headers: boot.headers });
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
      } else if (message.t === "done") {
        criticalModels.delete(message.model);
        if (criticalModels.size === 0) critical.resolve();
      } else {
        critical.resolve();
        db.receive({ syncId, actions: [] });
      }
    }
  }

  function schedulePush() {
    if (options.pushOnWrite === false || pushScheduled) return;
    pushScheduled = true;
    queueMicrotask(() => {
      pushScheduled = false;
      void sync().catch(() => {});
    });
  }

  async function pullOnce() {
    if (db.lastSyncId === null) {
      await bootstrap();
      return;
    }
    const relayed = [...relay.values()];
    const txs = [...db.core.unconfirmed(), ...relayed];
    db.core.markAllSent();
    const pull = await withToken("/pull");
    const res = await doFetch(pull.url, {
      method: "POST",
      headers: { "content-type": "application/json", ...pull.headers },
      body: JSON.stringify({
        protocol: PROTOCOL_VERSION,
        clientId: db.clientId,
        since: db.lastSyncId,
        knownGroups: [...db.groups],
        clientIds: [...new Set(relayed.map((tx) => tx.clientId))],
        pending: txs.map((tx) => tx.clientTxId),
        txs,
      }),
    });
    if (!res.ok || !res.body) throw new Error(`pull failed: ${res.status}`);
    for await (const line of ndjson(res.body)) {
      const message = line as
        | { t: "meta"; syncId: string; groups: string[]; schemaHash: string }
        | { t: "actions"; actions: SyncAction[] }
        | { t: "end"; syncId: string; confirmed: string[]; rejected: SyncPacket["rejected"] }
        | { t: "reset"; reason: string };
      if (message.t === "meta") {
        if (message.schemaHash !== options.schema.hash) {
          setStatus("outdated");
          throw new SchemaOutdatedError(message.schemaHash, options.schema.hash);
        }
      } else if (message.t === "actions") onServerPacket({ syncId: null, actions: message.actions });
      else if (message.t === "end") onServerPacket({ syncId: message.syncId, actions: [], confirmed: message.confirmed, rejected: message.rejected });
      else {
        // The server's log is behind our position (e.g. a database restore): start over.
        db.receive({ syncId: null, actions: [] });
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
        if (error instanceof SchemaOutdatedError) throw error;
        if (!realtime) setStatus("offline");
        throw error;
      }
    })().finally(() => {
      syncing = null;
      if (syncAgain) {
        syncAgain = false;
        void sync().catch(() => {});
      }
    });
    return syncing;
  }

  function installTriggers() {
    const target = options.focusTarget ?? (typeof window !== "undefined" ? (window as unknown as EventTarget) : undefined);
    if ((options.syncOnFocus ?? !realtime) && target) {
      const onFocus = () => void sync().catch(() => {});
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
      const timer = setInterval(() => void sync().catch(() => {}), options.syncIntervalMs);
      cleanups.push(() => clearInterval(timer));
    }
  }

  async function open() {
    if (!realtime) return;
    if (closed || offline || role !== "leader") return;
    setStatus("connecting");
    const { url } = await withToken("/live");
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    const ws = new WS(url);
    socket = ws;
    ws.onopen = () => {
      attempt = 0;
      const relayed = [...relay.values()];
      ws.send(JSON.stringify({ t: "hello", protocol: PROTOCOL_VERSION, clientId: db.clientId, since: db.lastSyncId, knownGroups: [...db.groups], clientIds: [...new Set(relayed.map((tx) => tx.clientId))] }));
      sendToServer([...db.core.unconfirmed(), ...relayed]);
      db.core.markAllSent();
      setStatus("online");
      all.resolve();
    };
    ws.onmessage = (event) => {
      const message = JSON.parse(String(event.data)) as { t: "packet"; packet: SyncPacket } | { t: "error"; code: string; message: string };
      if (message.t === "packet") onServerPacket(message.packet);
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

  let loadedFromStorage = false;

  /** Loads local data, or bootstraps from the network when there is none. */
  async function loadData(asLeader: boolean) {
    const loaded = (await options.storage?.load(db.core, { restoreOutbox: asLeader })) ?? false;
    loadedFromStorage = loaded;
    if (asLeader) options.storage?.attach(db.core);
    if (loaded) {
      critical.resolve();
      all.resolve();
    } else {
      await bootstrap();
    }
  }

  async function startNetwork() {
    installTriggers();
    if (realtime) await open();
    else if (options.syncOnLoad !== false) await sync().catch(() => {});
    else all.resolve();
  }

  async function becomeLeader() {
    role = "leader";
    options.storage?.attach(db.core, { dump: !loadedFromStorage });
    for (const tx of (await options.storage?.loadRelay()) ?? []) relay.set(tx.clientTxId, tx);
    await startNetwork();
  }

  async function startSingle() {
    await loadData(true);
    await startNetwork();
  }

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
        if (loaded) db.receive(message.packet);
        else buffered.push(message.packet);
      } else if (message.t === "txs" && role === "leader") {
        for (const tx of message.txs) relay.set(tx.clientTxId, tx);
        persistRelay();
        if (realtime) sendToServer(message.txs);
        else schedulePush();
      } else if (message.t === "sync" && role === "leader") {
        void sync()
          .catch(() => {})
          .finally(() => channel?.postMessage({ t: "synced", id: message.id } satisfies TabMessage));
      } else if (message.t === "synced" && role === "follower") {
        followerSyncs.get(message.id)?.();
        followerSyncs.delete(message.id);
      } else if (message.t === "status" && role === "follower") {
        status = message.status;
        statusAtom?.changed();
        // A (new) leader came online: hand it our unconfirmed transactions; the server dedupes.
        if (message.status === "online") {
          const pending = db.core.unconfirmed();
          if (pending.length) channel?.postMessage({ t: "txs", txs: pending } satisfies TabMessage);
          all.resolve();
        }
      }
    };
    await loadData(false);
    loaded = true;
    for (const packet of buffered.splice(0)) db.receive(packet);
    void locks.request(multi.name, async () => {
      if (closed) return;
      await becomeLeader();
      await closedSignal.promise;
    });
  }

  (options.multiTab ? startMultiTab(options.multiTab) : startSingle()).catch((error: Error) => {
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
      else void open();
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
      await options.storage?.close();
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
