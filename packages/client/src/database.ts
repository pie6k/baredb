import {
  clientHeaders,
  CLOSE_CODES,
  FORCE_SYNC_MAX_IDS,
  isErrorCode,
  isKnownAction,
  PARTIAL_MAX_LOADS,
  PROTOCOL_VERSION,
  type ErrorMessage,
  type Limits,
  type PartialRequest,
  type PullRequest,
  interestHash,
  persistedWireRow,
  type AccessPlan,
  type ForceSyncRequest,
  type ForceSyncResult,
  type InterestDelta,
  type ClientMessage,
  type LoadKey,
  type LoadMode,
  type LoadResult,
  type QueryRequest,
  type QueryResult,
  type Replay,
  type ReplayResult,
  type RevalidateRequest,
  type RevalidateResult,
  type TransactionRejection,
  type ServerMessage,
  type SessionPermission,
  type SessionState,
  type SessionViewer,
  type StreamMessage,
  type SyncPacket,
  type WireRow,
  type WireTransaction,
  type SchemaCompatibility,
  type SchemaRegistration,
} from "@clientdb/core";
import { isClaim, type AnySchema, type Claim, type ClaimKind, type ClaimValue, type ModelNames, type ViewerModel } from "@clientdb/schema";
import { ClientView, sameSession, sameViewer, type ClientOptions } from "./client";
import type { ReactiveAtom, ReactiveComputed, Reactivity } from "./reactivity";
import type { ClientStorage, StorageFactory } from "./storage";
import type { EntityOf, ModelAccessors, ModelsOption, QueryOptions, ReadOnlyEntity, ReadOnlyModelAccessors, RegisterCheck, TransactionHandle, UndoResult } from "./types";

export type SyncStatus = "idle" | "loading" | "bootstrapping" | "connecting" | "online" | "offline" | "outdated" | "closed";

export interface TabLocks {
  request(name: string, callback: () => Promise<void>): Promise<unknown>;
}

export interface MultiTabOptions {
  /** Channel and lock name (default: the storage name). */
  readonly name?: string;
  readonly locks?: TabLocks;
  readonly BroadcastChannel?: typeof globalThis.BroadcastChannel;
}

export interface DatabaseClientOptions<S extends AnySchema, M extends ModelsOption<S>> extends Omit<ClientOptions<S, M>, "transport" | "loader" | "query" | "forceSync" | "revalidate" | "interest" | "reach" | "sync"> {
  /**
   * `false`: a local database with no server (tests, previews). Default: sync with the server at `url`.
   */
  readonly network?: false;
  /**
   * A custom transport instead of HTTP (tests, in-process servers); `loader` serves partial loads, `query` server
   * queries, `forceSync` row reads, `revalidate` revalidations; `interest` and `reach` steer the custom stream.
   */
  readonly transport?: ClientOptions<S, M>["transport"];
  readonly loader?: ClientOptions<S, M>["loader"];
  readonly query?: ClientOptions<S, M>["query"];
  readonly forceSync?: ClientOptions<S, M>["forceSync"];
  readonly revalidate?: ClientOptions<S, M>["revalidate"];
  readonly interest?: ClientOptions<S, M>["interest"];
  readonly reach?: ClientOptions<S, M>["reach"];
  /**
   * HTTP base of the sync endpoints: absolute (`https://api.example.com/sync`) or relative to the page
   * (`/api/sync`, resolved against `location.href`). Default `"/api/sync"`.
   */
  readonly url?: string;
  /**
   * A token for the server to verify (`Authorization: Bearer …`), e.g. your auth provider's current JWT.
   * Not needed when the sync endpoints are on your app's origin: the session cookie is sent anyway.
   */
  readonly token?: () => Promise<string | null | undefined> | string | null | undefined;
  /**
   * Realtime updates over a WebSocket (default off: the client syncs over HTTP on load, on focus, on an
   * interval and after writes). `{ url }` puts the WebSocket on another host; the client then fetches a
   * short-lived token from `{url of the HTTP endpoints}/token` (see the server's `tokens` option).
   */
  readonly live?: boolean | { readonly url: string };
  readonly WebSocket?: typeof globalThis.WebSocket;
  readonly fetch?: typeof globalThis.fetch;
  /** Backoff between retries after a failed request or a dropped WebSocket (default 250 ms, doubling up to 10 s). */
  readonly reconnect?: { readonly minDelayMs?: number; readonly maxDelayMs?: number };
  /** Persistent local storage, e.g. `indexedDb()`. With stored data the client starts offline-first and resumes. */
  readonly storage?: StorageFactory;
  /** Share one connection between tabs (default: on whenever `storage` is set). */
  readonly multiTab?: boolean | MultiTabOptions;
  /** Pull right after start (default true). */
  readonly syncOnLoad?: boolean;
  /** Pull when the window regains focus, becomes visible or comes back online (default: `!live`). */
  readonly syncOnFocus?: boolean;
  /** Pull every N ms while the tab is visible (default 30 s without `live`; `false` turns it off). */
  readonly syncIntervalMs?: number | false;
  /** Without `live`, sync right after local writes (default true). */
  readonly pushOnWrite?: boolean;
  /** Where focus/visibility/online events come from (default `window`); tests pass an EventTarget. */
  readonly focusTarget?: EventTarget;
  /** Network and storage errors (the client keeps running and retries); `$status` shows `offline`. */
  readonly onError?: (error: Error) => void;
  /**
   * Called once when the server changed a model this client uses (`$version` is `"reloadRequired"`): this code can't
   * sync anymore, so writes are refused until the page reloads. `reload()` reloads the page. Default: in a browser, a
   * `confirm` dialog that reloads when accepted; elsewhere, nothing.
   */
  readonly onReloadRequired?: (event: { readonly reload: () => void }) => void;
}

/** The session the server verified (`db.$session`). Reactive. */
export interface ClientSession {
  /** Writes throw: the client was created with `readOnly: true`, or the server reports a read-only session. */
  readonly readOnly: boolean;
  /**
   * A claim as the server's session callback set it: `db.$session.claim(currentTeamClaim)`. An unset claim reads
   * `false` or `null` (also before the server answered).
   */
  claim<Kind extends ClaimKind>(claim: Claim<string, Kind>): ClaimValue<Kind>;
}

type ViewerEntity<S extends AnySchema> = [ViewerModel<S>] extends [never] ? EntityOf<S, ModelNames<S>> : EntityOf<S, ViewerModel<S>>;

export interface ActionOptions<S extends AnySchema, M = {}> {
  /**
   * Shows the action's outcome before the server answers. Runs before `fn`; the writes inside it (`update`,
   * `create`, `delete`) change rows on this device only: never sent, stored or undoable. They are undone when
   * `fn` fails, and replaced by the synced rows once the sync after `fn` completed. The argument is the client
   * with its write methods, so read-only clients can preview too.
   */
  readonly optimistic?: (db: ClientDb<S, M>) => void;
}

/** Client members of a database client: everything except the models, prefixed with `$`. */
export interface DatabaseApi<S extends AnySchema, M = {}> {
  readonly $schema: S;
  readonly $reactivity: Reactivity;
  /** The signed-in viewer's own row (null when anonymous or not known yet). Reactive. */
  readonly $viewer: ViewerEntity<S> | null;
  /**
   * The signed-in viewer's id, as the server verified it (null when anonymous or not known yet), available before their
   * row loads: `db.todo.create({ authorId: db.$viewerId!, … })`. Reactive.
   */
  readonly $viewerId: string | null;
  /** The rest of the session the server verified: claims and read-only. Reactive. */
  readonly $session: ClientSession;
  readonly $clientId: string;
  readonly $canUndo: boolean;
  readonly $canRedo: boolean;
  readonly $pendingCount: number;
  readonly $tokens: ReadonlySet<string>;
  readonly $lastSyncId: string | null;
  /** Sync state; reactive. */
  readonly $status: SyncStatus;
  /**
   * How the server's schema compares with this client's, after the last answer that said. `"current"`: the same.
   * `"updateAvailable"`: a newer server, but every model this client uses is unchanged, so it keeps syncing (offer a
   * reload). `"reloadRequired"`: a model it uses changed, so it stops syncing and refuses writes (see `onReloadRequired`).
   * Reactive.
   */
  readonly $version: SchemaCompatibility;
  /** `leader` owns the connection; `follower` tabs relay through it. Single-tab clients are leaders. */
  readonly $role: "leader" | "follower";
  /** Runs `fn` as one transaction: applied immediately, sent atomically, undone as one step. */
  $transaction(fn: () => void): TransactionHandle;
  $undo(): UndoResult | null;
  $redo(): UndoResult | null;
  /** Several transactions as one undo step. */
  $undoGroup<T>(fn: () => T): T;
  /**
   * Listens to every transaction the server rejects (their optimistic changes are already undone); returns
   * an unsubscribe function. Without any listener or `onTransactionError`, rejections are logged.
   */
  $onTransactionError(listener: (rejection: TransactionRejection) => void): () => void;
  /**
   * Runs `fn` (a server action, a tRPC mutation, a `fetch`), then waits for a sync that started after it
   * returned, so the changes it made on the server are on this device when the promise resolves. Resolves to
   * `fn`'s result, and rejects with `fn`'s error. When only that sync fails, it still resolves: the client
   * retries in the background and reports the error through `$status` and `onError`.
   *
   * ```ts
   * const project = await db.$action(() => {
   *   return createProject("Launch");
   * });
   * ```
   */
  $action<T>(fn: () => T | Promise<T>, options?: ActionOptions<S, M>): Promise<T>;
  /**
   * A derived value over this client's data, recomputed when what it read changes; works with whichever
   * reactivity the client uses (built-in signals or MobX).
   *
   * ```ts
   * const openCount = db.$computed(() => db.todo.where({ done: false }).count);
   * ```
   */
  $computed<T>(fn: () => T, equals?: (a: T, b: T) => boolean): ReactiveComputed<T>;
  /** Runs `fn` now and whenever this client's data it read changes, with the client's reactivity. Returns a disposer. */
  $effect(fn: () => void): () => void;
  /**
   * Resolves when the eager models are usable, from local storage or the network. Starts the client if it
   * hasn't started yet; safe to call any number of times. While the server can't be reached it stays pending
   * (the client retries); it rejects when the client is outdated (`SchemaOutdatedError`), the server refuses
   * the session (`SyncRequestError` with status 401 or 403) or its `load` (`NotAllowedError`), or the `url`
   * can't be resolved.
   */
  $ready(): Promise<void>;
  /**
   * Pushes pending writes and brings this device up to date with everything the server committed before the
   * call: resolves after a pull that started after it (with a pull in flight, the next one; calls made meanwhile
   * share it), and after the revalidations and loads it started are answered (rows a gained token grants). With a
   * live socket, a barrier on the socket instead of a pull. Follower tabs ask the leader.
   */
  $sync(): Promise<void>;
  /** Drops the WebSocket and reconnects immediately. */
  $reconnectNow(): void;
  /** Simulates going offline until `$reconnectNow()`. */
  $goOffline(): void;
  /** Stops syncing and closes storage. */
  $close(): Promise<void>;
  /**
   * Deletes local data and pending writes (call it on sign-out), in every tab sharing the storage. The client
   * starts again, empty, on next use.
   */
  $clear(): Promise<void>;
  /** Sends queued transactions now instead of at the end of the current microtask. */
  $flush(): void;
  /** Applies a server packet (custom transports, tests). */
  $receive(packet: SyncPacket): void;
  /** Bulk rows as arrays in schema field order, optionally followed by revision and groups (tests, custom bootstraps). */
  $ingest<N extends ModelNames<S>>(model: N, rows: readonly WireRow[]): void;
  $markCovered<N extends ModelNames<S>>(model: N, field: string | null, key: unknown): void;
  /** @internal The reactive view (used by storage, tabs and tests). */
  readonly $view: ClientView;
}

export type ClientDb<S extends AnySchema, M = {}> = DatabaseApi<S, M> & ModelAccessors<S, M>;

/** Members of `DatabaseApi` that write: a read-only client has none of them. */
type WriteMembers = "$transaction" | "$undo" | "$redo" | "$undoGroup" | "$canUndo" | "$canRedo" | "$viewer";

/** A client created with `readOnly: true`: no create, update, delete, archive, transactions or undo in its types. */
export type ReadOnlyClientDb<S extends AnySchema, M = {}> = Omit<DatabaseApi<S, M>, WriteMembers> & {
  /** The signed-in viewer's own row (null when anonymous or not known yet). Reactive. */
  readonly $viewer: ReadOnlyEntity<ViewerEntity<S>> | null;
} & ReadOnlyModelAccessors<S, M>;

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

/** The server changed a model this client uses (or speaks another protocol): reload the app. Ids are schema ids. */
export class SchemaOutdatedError extends Error {
  constructor(
    readonly serverSchema: string,
    readonly clientSchema: string,
  ) {
    super(`Schema mismatch: server ${serverSchema}, client ${clientSchema}; reload the app`);
  }
}

/** A sync request the server answered with an error status. */
export class SyncRequestError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }

  /** The server refused the session: retrying won't help until the user signs in again. */
  get unauthorized(): boolean {
    return this.status === 401 || this.status === 403;
  }
}

/**
 * The server's session may not do what the client asked (HTTP 403 `NotAllowed`): `"load"`, download more than
 * the session's `load` allows (the client stops syncing and `$ready()` rejects); `"forceSync"`, repair rows.
 */
export class NotAllowedError extends SyncRequestError {
  override name = "NotAllowedError";
  constructor(
    readonly permission: SessionPermission,
    message: string,
  ) {
    super(403, message);
  }
}

/** The server speaks another protocol (`ProtocolMismatch`, or a message or error code this client doesn't know): reload. */
function protocolMismatch(): SchemaOutdatedError {
  return new SchemaOutdatedError("protocol", String(PROTOCOL_VERSION));
}

/**
 * The error for a failed sync request: `SchemaOutdatedError` for another protocol (409, or an error code this client
 * doesn't know), `NotAllowedError` when the session may not, else `SyncRequestError`.
 */
async function requestFailure(res: Response, what: string): Promise<Error> {
  if (res.status === 409) return protocolMismatch();
  const body = (await res.json().catch(() => null)) as Partial<ErrorMessage> | null;
  if (body?.type === "error" && !isErrorCode(body.code)) return protocolMismatch();
  if (body?.code === "NotAllowed" && body.permission) return new NotAllowedError(body.permission, body.message ?? `${what}: not allowed`);
  return new SyncRequestError(res.status, `${what} failed: ${res.status}${body?.message ? ` ${body.code ? `${body.code}: ` : ""}${body.message}` : ""}`);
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

/** Transactions a request sends for the first time: this tab's (by id) and other tabs' (as stamped for it). */
interface FirstSent {
  readonly own: readonly string[];
  readonly others: readonly WireTransaction[];
}

/** Messages between tabs. */
type TabMessage =
  | { readonly t: "packet"; readonly packet: SyncPacket }
  | { readonly t: "outbox" }
  | { readonly t: "status"; readonly status: SyncStatus }
  | { readonly t: "reset" }
  | { readonly t: "sync"; readonly id: string }
  | { readonly t: "synced"; readonly id: string }
  /** A follower asks the leader for its server state (after loading from storage, which can lag the leader's packets). */
  | { readonly t: "resync"; readonly tab: string }
  /** The leader's server state, for one tab or (`tab: null`) every follower: they replace theirs with it. */
  | { readonly t: "snapshot"; readonly tab: string | null; readonly state: TabSnapshot }
  /** A follower's new interest, for the leader's stream (replay ids are prefixed with the asking tab's id). */
  | { readonly t: "interest"; readonly add: readonly string[]; readonly replays: readonly Replay[] }
  /** The answer to a replay a tab asked for (by its prefixed id). */
  | { readonly t: "replay"; readonly result: ReplayResult }
  /** A tab signs out: every tab stops and drops its data before that tab clears storage. */
  | { readonly t: "clear" };

interface TabSnapshot {
  readonly rows: Readonly<Record<string, readonly WireRow[]>>;
  readonly tokens: readonly string[];
  readonly planHash: string | null;
  readonly plan: AccessPlan | null;
  readonly syncId: string | null;
  readonly session: SessionState | undefined;
}

/** Tabs sharing storage coordinate through a BroadcastChannel and a Web Lock of this name. */
function tabsOf(options: DatabaseClientOptions<AnySchema, {}>, storage: ClientStorage | null) {
  if (!storage || options.multiTab === false) return null;
  const settings = typeof options.multiTab === "object" ? options.multiTab : {};
  return {
    name: settings.name ?? `clientdb-tabs:${(storage as { name?: string }).name ?? "default"}`,
    BroadcastChannel: settings.BroadcastChannel ?? globalThis.BroadcastChannel,
    locks: settings.locks ?? (globalThis.navigator as { locks?: TabLocks } | undefined)?.locks,
  };
}

/* ------------------------------------------------------------------------------------------------
 * HTTP transport
 * ---------------------------------------------------------------------------------------------- */

const DEFAULT_SYNC_URL = "/api/sync";

/** A mistake in the client's options: retrying can't fix it. */
class ConfigurationError extends Error {}

/** Absolute base URL (no trailing slash); relative URLs resolve against the page's `location`. */
function resolveSyncUrl(url: string = DEFAULT_SYNC_URL, base: string | undefined = (globalThis as { location?: { href?: string } }).location?.href): string {
  let resolved: URL;
  try {
    resolved = new URL(url, base);
  } catch {
    throw new ConfigurationError(
      base
        ? `createDatabaseClient: invalid url "${url}"`
        : `createDatabaseClient: url "${url}" is relative and there is no page location to resolve it against; pass an absolute URL (e.g. "https://app.example.com${url.startsWith("/") ? url : `/${url}`}")`,
    );
  }
  return resolved.href.replace(/\/$/, "");
}

const randomId = () => Math.random().toString(36).slice(2);

/** The server reported another viewer than the stored data's: start over. */
class ViewerChanged extends Error {}

function sessionOf(message: SessionState): SessionState {
  return { viewer: message.viewer, claims: message.claims, readOnly: message.readOnly };
}

class HttpTransport {
  private readonly doFetch: typeof fetch;
  private resolvedBase: string | null = null;
  private resolvedLiveBase: string | null | undefined;
  /** Sent with every request (`ClientDB-Client-Id`), so a server can tell this client's open socket that its session changed. */
  clientId: () => string | null = () => null;
  /** The plan the client evaluates with (`ClientDB-Plan-Hash`): answers carry the plan when it differs. */
  planHash: () => string | null = () => null;
  /** The server's limits, from its last `meta` or `hello` (null before the first). */
  limits: Limits | null = null;
  private syncToken: { token: string; expiresAt: number } | null = null;

  constructor(
    private readonly options: Pick<DatabaseClientOptions<AnySchema, {}>, "url" | "token" | "fetch" | "live">,
    private readonly schema: AnySchema,
  ) {
    this.doFetch = options.fetch ?? ((input, init) => globalThis.fetch(input, init));
  }

  /** This client's schema id, sent on every request (`ClientDB-Schema`, the WebSocket `hello`'s `schema`). */
  get schemaId(): string {
    return this.schema.id;
  }

  /** Told how the server's schema compares with this client's, on every response that says (`meta`, the WebSocket `hello`). */
  versionChanged: (version: SchemaCompatibility, serverSchema: string) => void = () => {};

  /** Resolved on first use, not at creation: a module-level client is also evaluated during SSR (no `location`). */
  get base(): string {
    return (this.resolvedBase ??= resolveSyncUrl(this.options.url));
  }

  private get liveBase(): string | null {
    if (this.resolvedLiveBase === undefined) this.resolvedLiveBase = typeof this.options.live === "object" ? resolveSyncUrl(this.options.live.url) : null;
    return this.resolvedLiveBase;
  }

  private async token(): Promise<string | null> {
    return (await this.options.token?.()) ?? null;
  }

  /**
   * Sends a request with the client's credentials and schema id. A server that doesn't know the schema id (a newer
   * client than the server's release, say) answers `SchemaUnknown`: the client registers its manifest and asks again.
   */
  private async send(path: string, init: RequestInit = {}, params: Record<string, string> = {}): Promise<Response> {
    for (let attempt = 0; ; attempt++) {
      const token = await this.token();
      const url = new URL(`${this.base}${path}`);
      for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
      const headers: Record<string, string> = {
        ...clientHeaders({ schema: this.schema.id, clientId: this.clientId(), planHash: this.planHash() }),
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(init.headers as Record<string, string> | undefined),
      };
      const res = await this.doFetch(url, { ...init, headers });
      if (res.status !== 412 || attempt > 0) return res;
      await this.registerSchema();
    }
  }

  /** Records this client's manifest on the server (`POST …/schema`), so it resolves the client's schema id. */
  async registerSchema(): Promise<void> {
    const res = await this.send("/schema", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ models: this.schema.manifest } satisfies SchemaRegistration) });
    if (!res.ok) throw await requestFailure(res, "schema registration");
  }

  private post(path: string, body: unknown): Promise<Response> {
    return this.send(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  }

  /** A sync token for a WebSocket on another host, minted by the server's `GET …/token`. */
  private async liveToken(): Promise<string | null> {
    if (this.syncToken && this.syncToken.expiresAt - Date.now() > 30_000) return this.syncToken.token;
    return this.renewLiveToken();
  }

  /** When the live socket's sync token expires (epoch ms); null when the socket isn't authenticated by one. */
  get liveTokenExpiresAt(): number | null {
    return this.liveBase ? (this.syncToken?.expiresAt ?? null) : null;
  }

  /** A new sync token, sent on the open socket before the old one expires so the server keeps it open. */
  async renewLiveToken(): Promise<string> {
    const res = await this.send("/token", { credentials: "include" });
    if (!res.ok) throw await requestFailure(res, "/token");
    this.syncToken = (await res.json()) as { token: string; expiresAt: number };
    return this.syncToken.token;
  }

  forgetLiveToken() {
    this.syncToken = null;
  }

  /** WebSocket URL; browsers can't set WebSocket headers, so the token goes in the query string. */
  async liveUrl(): Promise<URL> {
    const url = new URL(`${this.liveBase ?? this.base}/live`);
    url.protocol = url.protocol === "https:" ? "wss:" : url.protocol === "http:" ? "ws:" : url.protocol;
    const token = this.liveBase ? await this.liveToken() : await this.token();
    if (token) url.searchParams.set("token", token);
    return url;
  }

  private async stream(path: string, init: RequestInit, params?: Record<string, string>): Promise<AsyncGenerator<StreamMessage>> {
    const res = await this.send(path, init, params);
    if (!res.ok) throw await requestFailure(res, path);
    if (!res.body) throw new SyncRequestError(res.status, `${path} failed: empty response`);
    return this.checked(ndjson(res.body));
  }

  private async *checked(messages: AsyncGenerator<StreamMessage>): AsyncGenerator<StreamMessage> {
    for await (const message of messages) {
      if (!STREAM_MESSAGES.has(message.type)) throw protocolMismatch();
      if (message.type === "meta") {
        this.limits = message.limits;
        this.versionChanged(message.compatibility, message.schema);
        if (message.compatibility === "reloadRequired") throw new SchemaOutdatedError(message.schema, this.schema.id);
      }
      if (message.type === "error") throw isErrorCode(message.code) ? new Error(`${message.code}: ${message.message}`) : protocolMismatch();
      yield message;
    }
  }

  /** `models`: only these of the models `load` holds whole (`"lazy"`: no rows at all, meta only). */
  bootstrap(options: { models?: readonly string[]; load: LoadMode }) {
    const params: Record<string, string> = {};
    if (options.models) params.models = options.models.join(",");
    if (options.load !== "schema") params.load = options.load;
    return this.stream("/bootstrap", {}, params);
  }

  pull(body: PullRequest) {
    return this.stream("/pull", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  }

  /**
   * Rows of lazy models for every load key in `loads` (with their eager relations): one request per `limits.loads`,
   * merged into one answer read at the earliest of their stamps.
   */
  async partial(loads: readonly LoadKey[]): Promise<LoadResult> {
    const results = await Promise.all(chunked(loads, this.limits?.loads ?? PARTIAL_MAX_LOADS).map((chunk) => this.partialChunk(chunk)));
    return merged(results, (result) => ({ actions: result.actions, covered: result.covered }));
  }

  private async partialChunk(loads: readonly LoadKey[]): Promise<LoadResult> {
    const body: PartialRequest = { loads: loads.map((load) => ({ model: load.model, field: load.field, key: load.field === null ? null : String(load.key) })) };
    const res = await this.post("/partial", body);
    if (!res.ok) throw await requestFailure(res, "partial load");
    return (await res.json()) as LoadResult;
  }

  /** Reads held rows again (`POST /revalidate`). */
  async revalidate(request: RevalidateRequest): Promise<RevalidateResult> {
    const res = await this.post("/revalidate", request);
    if (!res.ok) throw await requestFailure(res, "revalidate");
    return (await res.json()) as RevalidateResult;
  }

  /** One page of a server query (`POST /query`). */
  async query(request: QueryRequest): Promise<QueryResult> {
    const res = await this.post("/query", request);
    if (!res.ok) throw await requestFailure(res, "query");
    return (await res.json()) as QueryResult;
  }

  /** Reads rows again (`POST /force-sync`): one request per `limits.forceSyncIds` ids, merged like `partial`. */
  async forceSync(request: ForceSyncRequest): Promise<ForceSyncResult> {
    const results = await Promise.all(
      chunked(request.ids, this.limits?.forceSyncIds ?? FORCE_SYNC_MAX_IDS).map(async (ids) => {
        const res = await this.post("/force-sync", { model: request.model, ids } satisfies ForceSyncRequest);
        if (!res.ok) throw await requestFailure(res, "forceSync");
        return (await res.json()) as ForceSyncResult;
      }),
    );
    return merged(results, (result) => ({ actions: result.actions, covered: result.covered, missing: result.missing }));
  }
}

function chunked<T>(items: readonly T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let start = 0; start < items.length; start += size) chunks.push(items.slice(start, start + size));
  return chunks.length ? chunks : [[]];
}

/**
 * Answers of one request split by the server's limits, as one: read at the earliest of their stamps, which keeps the
 * merged answer as conservative as its oldest part (each part's rows carry their own stamps).
 */
function merged<T extends LoadResult>(results: readonly T[], lists: (result: T) => Partial<Record<keyof T, readonly unknown[]>>): T {
  if (results.length === 1) return results[0]!;
  const earliest = results.reduce((first, result) => (result.stamp < first.stamp ? result : first));
  const combined: Record<string, unknown[]> = {};
  for (const result of results) for (const [key, list] of Object.entries(lists(result))) (combined[key] ??= []).push(...(list as unknown[]));
  const plan = results.find((result) => result.plan)?.plan;
  return { ...earliest, ...(plan ? { plan } : {}), ...combined };
}

/** Stream lines of this protocol version; any other means the server speaks another (`ProtocolMismatch`). */
const STREAM_MESSAGES: ReadonlySet<string> = new Set<StreamMessage["type"]>(["meta", "rows", "done", "covered", "actions", "replay", "end", "revalidate", "reset", "interestUnknown", "error"]);

/** Server WebSocket messages of this protocol version. */
const SERVER_MESSAGES: ReadonlySet<string> = new Set<ServerMessage["type"]>(["hello", "session", "packet", "replay", "synced", "revalidate", "reset", "error"]);

/* ------------------------------------------------------------------------------------------------
 * Driver: one run of loading and syncing (replaced by `$clear()`)
 * ---------------------------------------------------------------------------------------------- */

interface Driver {
  start(): void;
  readonly started: boolean;
  ready(): Promise<void>;
  readonly status: SyncStatus;
  readonly role: "leader" | "follower";
  sync(): Promise<void>;
  /**
   * Resolves once a pull that starts after the call succeeds, however many retries that takes, or once syncing
   * stops (closed, outdated client, refused session).
   */
  afterSync(): Promise<void>;
  reconnectNow(): void;
  goOffline(): void;
  /**
   * Stops syncing and closes storage, journaling unconfirmed transactions first unless `discard` (the data is
   * being cleared). Resolves, and releases the leader lock, once nothing more is written.
   */
  close(options?: { readonly discard?: boolean }): Promise<void>;
  /** Called by the view when new local transactions exist. */
  onLocalTxs(): void;
  /** Called by the view when the replica wants more of the stream (see `ClientOptions.interest`). */
  interest(delta: InterestDelta): void;
}

interface DriverHost {
  readonly view: ClientView;
  readonly http: HttpTransport;
  readonly storage: ClientStorage | null;
  readonly options: DatabaseClientOptions<AnySchema, {}>;
  setStatus(status: SyncStatus): void;
  report(error: unknown): void;
  /** Another tab signs out: drop this driver and the view's data. */
  clearedElsewhere(): void;
  /** Resolves once another tab's sign-out finished clearing storage. */
  readonly cleared: Promise<void>;
}

const SESSION_RECONNECT_MS = 10_000;

function createDriver(host: DriverHost): Driver {
  const { view, http, storage, options } = host;
  const realtime = !!options.live;
  const load = options.load ?? "schema";
  const lazy = load === "lazy";
  const multiTab = tabsOf(options, storage);
  /**
   * Interest-scoped delivery: tabs share the leader's stream, and the leader doesn't know which rows the other tabs
   * keep, so multi-tab clients ask for every change.
   */
  const scoped = !multiTab;
  /** The interest set the server has from this client's last answered pull: later pulls name it by hash or change it. */
  let sentInterest: { readonly hash: string; readonly addresses: ReadonlySet<string> } | null = null;
  const tabName = multiTab?.name ?? "";
  const tabId = randomId();
  const ready = new Deferred();
  const closedSignal = new Deferred();
  const cleanups: (() => void)[] = [];
  const followerSyncs = new Map<string, () => void>();

  let started = false;
  let status: SyncStatus = "idle";
  let role: "leader" | "follower" = multiTab ? "follower" : "leader";
  let closed = false;
  /** An outdated client or a refused session: no retries until something starts syncing again. */
  let stopped = false;
  let offline = false;
  let socket: WebSocket | null = null;
  let attempt = 0;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let networkStarted = false;
  let retryAttempt = 0;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let channel: BroadcastChannel | null = null;
  /** The pull (or live barrier) in flight, and the one queued behind it, shared by every caller meanwhile. */
  let pulling: Promise<void> | null = null;
  let queuedPull: Promise<void> | null = null;
  let pullsStarted = 0;
  /** `afterSync()` callers: resolved by the first pull numbered above `after` that succeeds. */
  const syncWaiters = new Set<{ readonly after: number; readonly resolve: () => void }>();
  /** The socket once its `hello` is sent, and its barriers waiting for `synced` (resolved with false when it closes). */
  let liveSocket: WebSocket | null = null;
  const barriers = new Map<string, (answered: boolean) => void>();
  /**
   * An answer showed the requests' session holding other tokens than the socket's (a cookie switched to another role
   * of the same user): the socket reconnects, so the server resolves its session from the current credentials. At
   * most once per `SESSION_RECONNECT_MS`, in case both keep disagreeing.
   */
  let sessionReconnectAt = -Infinity;
  view.replica.onSessionDiverged = () => {
    if (!liveSocket || Date.now() - sessionReconnectAt < SESSION_RECONNECT_MS) return;
    sessionReconnectAt = Date.now();
    // A sync token carries the session it was minted with: the reconnect asks for a new one.
    http.forgetLiveToken();
    liveSocket.close();
  };
  cleanups.push(() => {
    view.replica.onSessionDiverged = null;
  });
  let connecting: Promise<void> | null = null;
  /** A fresh load after the server answered `reset` (see `startOver`). */
  let starting: Promise<void> | null = null;
  /** A revalidation of everything held after the server answered `revalidate`: the socket reconnects after it. */
  let revalidating: Promise<void> | null = null;
  /** Replays not answered yet (this tab's and followers'), by id prefixed with the asking tab's id: resent on every pull or socket. */
  const replays = new Map<string, Replay>();
  let pushScheduled = false;
  /** The session the stored data belongs to (undefined: nothing stored or never verified). */
  let storedSession: SessionState | undefined;
  /** Transactions sent on the current WebSocket connection. */
  const sentOnSocket = new Set<string>();
  /** Own unconfirmed transactions already written to the storage outbox, with the base written. */
  const journaled = new Map<string, string | undefined>();
  /** Transactions this socket sent first (see `outgoing`). */
  let firstSentOnSocket: FirstSent = { own: [], others: [] };
  /** Eager models whose stored rows were dropped: the leader fetches them before resuming, retrying until it succeeds. */
  let staleModels: readonly string[] = [];
  const report = host.report;

  function setStatus(next: SyncStatus) {
    status = next;
    host.setStatus(next);
    if (role === "leader") channel?.postMessage({ t: "status", status: next } satisfies TabMessage);
  }

  /**
   * Applies the session the server verified. When stored data belongs to another viewer, it is deleted (in
   * memory and on disk) and `ViewerChanged` asks the caller to start over with a bootstrap.
   */
  async function verifiedSession(session: SessionState, midStream: boolean) {
    const previous: SessionViewer | undefined = storedSession !== undefined ? storedSession.viewer : view.viewer;
    if (previous !== undefined && !sameViewer(previous, session.viewer)) {
      view.clear();
      journaled.clear();
      replays.clear();
      await storage?.clear();
      channel?.postMessage({ t: "reset" } satisfies TabMessage);
      storedSession = undefined;
      if (midStream) {
        view.setSession(session);
        throw new ViewerChanged();
      }
    }
    view.setSession(session);
    if (storage && !(storedSession && sameSession(storedSession, session))) {
      storedSession = session;
      await storage.setSession(session);
    }
  }

  /**
   * Everything not yet confirmed, about to be sent: this tab's outbox plus (multi-tab) other tabs' journaled
   * transactions. Each carries its base (`WireTransaction.baseSyncId`), stored before it goes out; `firstSent` names those
   * this send stamps, which count as never sent again if the server refuses the request unapplied (`unsend`).
   */
  async function outgoing(): Promise<{ transactions: WireTransaction[]; firstSent: FirstSent }> {
    const stored = storage && multiTab ? await storage.outbox() : [];
    const storedBases = new Map(stored.flatMap((tx) => (tx.baseSyncId === undefined ? [] : [[tx.clientTransactionId, tx.baseSyncId] as const])));
    const own = view.stampOutbox(storedBases);
    await journal();
    const mine = view.unconfirmed();
    const ids = new Set(mine.map((tx) => tx.clientTransactionId));
    const syncId = view.replica.syncId;
    const others = stored.filter((tx) => !ids.has(tx.clientTransactionId));
    const stamped = syncId === null ? [] : others.filter((tx) => tx.baseSyncId === undefined).map((tx) => ({ ...tx, baseSyncId: syncId }));
    if (stamped.length) await storage!.outboxPut(stamped);
    const stampedIds = new Set(stamped.map((tx) => tx.clientTransactionId));
    return { transactions: [...mine, ...others.filter((tx) => !stampedIds.has(tx.clientTransactionId)), ...stamped], firstSent: { own, others: stamped } };
  }

  /** The server refused the request unapplied (`reset`): what it sent first counts as never sent. */
  async function unsend(firstSent: FirstSent) {
    if (firstSent.own.length) view.unstampOutbox(firstSent.own);
    await journal();
    if (firstSent.others.length) await storage!.outboxPut(firstSent.others.map(({ baseSyncId: _base, ...tx }) => tx));
  }

  /** Keeps the durable outbox in step with this tab's unconfirmed transactions (and their bases). */
  async function journal() {
    if (!storage) return;
    const current = view.unconfirmed();
    const ids = new Set(current.map((tx) => tx.clientTransactionId));
    const changed = current.filter((tx) => !journaled.has(tx.clientTransactionId) || journaled.get(tx.clientTransactionId) !== tx.baseSyncId);
    const removed = [...journaled.keys()].filter((id) => !ids.has(id));
    for (const tx of changed) journaled.set(tx.clientTransactionId, tx.baseSyncId);
    for (const id of removed) journaled.delete(id);
    await storage.outboxPut(changed);
    await storage.outboxDelete(removed);
  }

  /** New local transactions: journal them, then send (leader) or tell the leader (follower). */
  function onLocalTxs() {
    view.markAllSent();
    if (!started) return;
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
    const ws = socket;
    if (ws?.readyState !== 1) return;
    const { transactions: all, firstSent } = await outgoing();
    if (socket !== ws) return unsend(firstSent);
    const transactions = all.filter((tx) => !sentOnSocket.has(tx.clientTransactionId));
    if (!transactions.length) return;
    for (const tx of transactions) sentOnSocket.add(tx.clientTransactionId);
    firstSentOnSocket = { own: [...firstSentOnSocket.own, ...firstSent.own], others: [...firstSentOnSocket.others, ...firstSent.others] };
    ws.send(JSON.stringify({ type: "transactions", transactions } satisfies ClientMessage));
  }

  function onServerPacket(received: SyncPacket) {
    const packet = withKnownActions(received);
    view.receive(packet);
    channel?.postMessage({ t: "packet", packet } satisfies TabMessage);
    const settled = [...(packet.confirmed ?? []), ...(packet.rejected ?? []).map((r) => r.clientTransactionId)];
    if (settled.length && storage) void storage.outboxDelete(settled).catch(report);
    void journal().catch(report);
  }

  /** The replica wants changes of more addresses, or replays of what they received behind the stream. */
  function onInterest(delta: InterestDelta) {
    const asked = delta.replays.map((replay) => ({ ...replay, id: `${tabId}:${replay.id}` }));
    if (role === "follower" && channel) {
      if (asked.length) channel.postMessage({ t: "interest", add: [], replays: asked } satisfies TabMessage);
      return;
    }
    addInterest(scoped ? delta.add : [], asked);
  }

  /** Leader: tells the stream about new interest (the next pull or the open socket; a new socket sends it all again). */
  function addInterest(add: readonly string[], asked: readonly Replay[]) {
    for (const replay of asked) replays.set(replay.id, replay);
    if (!realtime) {
      if (asked.length) void sync().catch(report);
      return;
    }
    const ws = liveSocket;
    if (!ws) return;
    if (add.length) ws.send(JSON.stringify({ type: "interest", add } satisfies ClientMessage));
    for (const replay of asked) ws.send(JSON.stringify({ type: "interest", add: [], replay } satisfies ClientMessage));
  }

  /** A replay's answer: this tab's applies here, another tab's goes to it. */
  function onReplay(received: ReplayResult) {
    if (!replays.delete(received.id) && role === "leader") return;
    const result = received.actions ? withKnownActions(received) : received;
    const prefix = `${tabId}:`;
    if (result.id.startsWith(prefix)) view.applyReplay({ ...result, id: result.id.slice(prefix.length) });
    else if (role === "leader") channel?.postMessage({ t: "replay", result } satisfies TabMessage);
  }

  /**
   * Actions of a type this client doesn't know (a newer server) are dropped, and everything held is revalidated, so
   * the client never keeps rows those actions changed.
   */
  function withKnownActions<T extends { readonly actions: readonly { readonly type: string }[] | null }>(answer: T): T {
    const known = answer.actions?.filter(isKnownAction);
    if (!known || known.length === answer.actions!.length) return answer;
    void revalidateAll().catch(report);
    return { ...answer, actions: known };
  }

  /**
   * The server can't catch this client up from its position (pruned past it): reads everything held again, then
   * followers take this tab's state.
   */
  function revalidateAll(): Promise<void> {
    revalidating ??= view
      .revalidateAll()
      .then(() => announce(null))
      .finally(() => {
        revalidating = null;
      });
    return revalidating;
  }

  /** A full bootstrap, or a refetch of `models`. A lazy client gets only the session's meta (tokens, plan, sync id, viewer). */
  async function bootstrap(models?: readonly string[]) {
    setStatus("bootstrapping");
    let syncId: string | null = null;
    let ended = false;
    for await (const message of await http.bootstrap({ models, load })) {
      if (message.type === "meta") {
        await verifiedSession(sessionOf(message), false);
        if (models) continue;
        syncId = message.syncId;
        view.setAccess({ tokens: message.tokens ?? [], planHash: message.planHash, plan: message.plan });
      } else if (message.type === "rows") view.ingest(message.model, message.rows);
      else if (message.type === "covered") view.markLoaded(message.covered);
      else if (message.type === "end") {
        ended = true;
        if (!models) view.receive({ syncId, actions: [] });
      }
    }
    // A stream cut short (a dropped connection, a proxy timeout) has no `end`: what arrived isn't all there is.
    if (!ended) throw new SyncRequestError(0, "bootstrap ended before the server finished sending");
  }

  /**
   * The server can't catch this client up (it pruned its log past our position, or was restored from a backup):
   * loads afresh, dropping rows the server no longer sends, keeping unsent changes.
   */
  function startOver(): Promise<void> {
    starting ??= view
      .replaceServerState(() => bootstrap(), (meta) => !view.replica.isLazy(meta))
      .then(() => announce(null))
      .finally(() => {
        starting = null;
      });
    return starting;
  }

  /** A first load, or a load after the viewer changed (followers were told to `reset` and wait for it). */
  async function freshLoad() {
    const models = staleModels;
    await bootstrap();
    await refetched(models);
    announce(null);
  }

  async function refetchStale() {
    const models = staleModels;
    await bootstrap(models);
    await refetched(models);
    announce(null);
  }

  async function refetched(models: readonly string[]) {
    if (!models.length) return;
    staleModels = staleModels.filter((model) => !models.includes(model));
    await storage?.refetched(models);
  }

  /** Leader: posts its server state (eager models) to followers, which replace theirs with it. */
  function announce(tab: string | null) {
    if (!channel || role !== "leader") return;
    const rows: Record<string, WireRow[]> = {};
    for (const r of view.snapshot()) {
      const meta = view.schema.meta[r.model];
      if (!meta || view.replica.isLazy(meta) || r.row === null) continue;
      (rows[r.model] ??= []).push(persistedWireRow(r));
    }
    const { replica } = view;
    const state: TabSnapshot = { rows, tokens: [...replica.tokens], planHash: replica.planHash, plan: replica.plan, syncId: replica.syncId, session: view.session };
    channel.postMessage({ t: "snapshot", tab, state } satisfies TabMessage);
  }

  /** Follower: replaces its server state with the leader's; lazy models reload what this tab had loaded. */
  function adopt(state: TabSnapshot) {
    if (state.session !== undefined) view.setSession(state.session);
    void view
      .replaceServerState(
        async () => {
          if (state.planHash !== null) view.setAccess({ tokens: state.tokens, planHash: state.planHash, plan: state.plan ?? undefined });
          for (const [model, rows] of Object.entries(state.rows)) view.ingest(model, rows);
          view.receive({ syncId: state.syncId, actions: [] });
        },
        (meta) => !view.replica.isLazy(meta),
      )
      .catch(report);
  }

  function schedulePush() {
    if (options.pushOnWrite === false || pushScheduled) return;
    pushScheduled = true;
    queueMicrotask(() => {
      pushScheduled = false;
      void sync().catch(report);
    });
  }

  /** A pull's interest: the whole set the first time, then its hash with what changed since the last answered pull. */
  function pullInterest(): { fields: Pick<PullRequest, "interest" | "interestHash" | "interestChange">; sent: typeof sentInterest } {
    const list = scoped ? view.replica.interest() : undefined;
    if (!list) return { fields: {}, sent: null };
    const addresses = new Set(list);
    const sent = { hash: interestHash(addresses), addresses };
    const last = sentInterest;
    if (!last) return { fields: { interest: list, interestHash: sent.hash }, sent };
    if (last.hash === sent.hash) return { fields: { interestHash: sent.hash }, sent };
    const add = list.filter((address) => !last.addresses.has(address));
    const remove = [...last.addresses].filter((address) => !addresses.has(address));
    if (add.length + remove.length >= addresses.size) return { fields: { interest: list, interestHash: sent.hash }, sent };
    return { fields: { interestHash: sent.hash, interestChange: { baseHash: last.hash, add, remove } }, sent };
  }

  async function pullOnce() {
    if (view.replica.syncId === null) return freshLoad();
    if (staleModels.length) await refetchStale();
    const { transactions, firstSent } = await outgoing();
    const own = view.clientId;
    const interest = pullInterest();
    let ended = false;
    try {
      for await (const message of await http.pull({
        ...(load === "schema" ? {} : { load }),
        sinceSyncId: view.replica.syncId,
        knownTokens: [...view.replica.tokens],
        ...interest.fields,
        ...(replays.size ? { replays: [...replays.values()] } : {}),
        clientIds: [...new Set(transactions.map((tx) => tx.clientId).filter((id) => id !== own))],
        pending: transactions.map((tx) => tx.clientTransactionId),
        transactions,
      })) {
        if (message.type === "interestUnknown") {
          sentInterest = null;
          return pullOnce();
        }
        sentInterest = interest.sent;
        if (message.type === "meta") await verifiedSession(sessionOf(message), true);
        else if (message.type === "actions") onServerPacket({ syncId: null, actions: message.actions });
        else if (message.type === "replay") onReplay(message);
        else if (message.type === "end") {
          ended = true;
          onServerPacket({ syncId: message.syncId ?? null, actions: [], confirmed: message.confirmed ?? [], rejected: message.rejected ?? [] });
        } else if (message.type === "revalidate") {
          await unsend(firstSent);
          await revalidateAll();
          return pullOnce();
        } else if (message.type === "reset") {
          await unsend(firstSent);
          await startOver();
          // The outbox stays: send it now, so its confirmations come from the new position.
          return pullOnce();
        }
      }
      if (!ended) throw new SyncRequestError(0, "pull ended before the server finished sending");
    } catch (error) {
      if (!(error instanceof ViewerChanged)) throw error;
      await freshLoad();
    }
  }

  /**
   * Resolves after a pull that started after the call: with a pull in flight, the next one (shared by every
   * caller until it starts). A live socket answers with a barrier instead of a pull.
   */
  function sync(): Promise<void> {
    start();
    if (closed) return Promise.resolve();
    if (role === "follower" && channel) {
      const id = randomId();
      const done = new Promise<void>((resolve) => followerSyncs.set(id, resolve));
      channel.postMessage({ t: "sync", id } satisfies TabMessage);
      return done;
    }
    if (queuedPull) return queuedPull;
    if (!pulling) return runPull();
    queuedPull = pulling
      .catch(() => {})
      .then(() => {
        queuedPull = null;
        return runPull();
      });
    return queuedPull;
  }

  function runPull(): Promise<void> {
    if (closed) return Promise.resolve();
    const number = ++pullsStarted;
    pulling = (async () => {
      if (await liveBarrier()) return;
      try {
        await pullOnce();
        stopped = false;
        retryAttempt = 0;
        if (retryTimer) clearTimeout(retryTimer);
        retryTimer = null;
        if (!realtime || status !== "online") setStatus("online");
        ready.resolve();
      } catch (error) {
        failed(error);
        throw error;
      }
    })()
      .then(() => {
        for (const waiter of syncWaiters) {
          if (waiter.after >= number) continue;
          syncWaiters.delete(waiter);
          waiter.resolve();
        }
      })
      .finally(() => {
        pulling = null;
      });
    return pulling;
  }

  /**
   * Live: sends this tab's unsent transactions, then `{ t: "sync" }`; the server answers `synced` once everything
   * committed before it is delivered on this socket. False without an open socket, or when it closes first.
   */
  async function liveBarrier(): Promise<boolean> {
    const ws = liveSocket;
    if (!ws) return false;
    await deliver();
    if (liveSocket !== ws) return false;
    const id = randomId();
    const answered = new Promise<boolean>((resolve) => barriers.set(id, resolve));
    ws.send(JSON.stringify({ type: "sync", id } satisfies ClientMessage));
    return answered;
  }

  function endBarriers() {
    for (const resolve of barriers.values()) resolve(false);
    barriers.clear();
  }

  function backoff(attempt: number): number {
    const min = options.reconnect?.minDelayMs ?? 250;
    const max = options.reconnect?.maxDelayMs ?? 10_000;
    return Math.min(max, min * 2 ** attempt) * (0.5 + Math.random() / 2);
  }

  /** A request failed: an outdated client or a refused session stops; anything else retries with backoff. */
  function failed(error: unknown) {
    if (closed) return;
    if (error instanceof SchemaOutdatedError) {
      setStatus("outdated");
      return stop(error);
    }
    if (!(realtime && socket)) setStatus("offline");
    if ((error instanceof SyncRequestError && error.unauthorized) || error instanceof ConfigurationError) return stop(error);
    scheduleRetry();
  }

  /** Syncing stopped until something new starts it (a focus, `$reconnectNow`): nothing waits for a sync meanwhile. */
  function stop(error: Error) {
    stopped = true;
    ready.reject(error);
    for (const waiter of syncWaiters) waiter.resolve();
    syncWaiters.clear();
  }

  function scheduleRetry() {
    if (closed || offline || retryTimer) return;
    retryTimer = setTimeout(() => {
      retryTimer = null;
      void resume().catch(report);
    }, backoff(retryAttempt++));
  }

  function resume(): Promise<void> {
    return realtime ? connect() : sync();
  }

  /** Realtime: a first visit needs the viewer's rows before the socket can resume from a sync id. */
  function connect(): Promise<void> {
    if (connecting) return connecting;
    if (socket || closed || offline || role !== "leader") return Promise.resolve();
    connecting = (async () => {
      try {
        if (starting) await starting;
        if (revalidating) await revalidating;
        if (view.replica.syncId === null) await freshLoad();
        else if (staleModels.length) await refetchStale();
        await open();
      } catch (error) {
        failed(error);
        throw error;
      }
    })().finally(() => {
      connecting = null;
    });
    return connecting;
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
    const interval = options.syncIntervalMs ?? (realtime ? false : 30_000);
    if (interval) {
      // Only while the tab is visible: hidden tabs catch up on focus.
      const timer = setInterval(() => {
        if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
        void sync().catch(report);
      }, interval);
      cleanups.push(() => clearInterval(timer));
    }
  }

  /** A registration of this client's schema after the socket answered `SchemaUnknown`: the next socket waits for it. */
  let schemaRegistration: Promise<void> | null = null;

  async function open() {
    if (closed || offline || role !== "leader") return;
    setStatus("connecting");
    if (schemaRegistration) await schemaRegistration;
    const WS = options.WebSocket ?? globalThis.WebSocket;
    const ws = new WS(await http.liveUrl());
    socket = ws;
    let renewTimer: ReturnType<typeof setTimeout> | null = null;
    // The server closes a token socket when its token expires: send a new one a little before.
    const scheduleRenewal = () => {
      const expiresAt = http.liveTokenExpiresAt;
      if (expiresAt === null) return;
      const remaining = expiresAt - Date.now();
      renewTimer = setTimeout(
        () => {
          if (socket !== ws) return;
          http.renewLiveToken().then((token) => {
            if (socket !== ws || ws.readyState !== 1) return;
            ws.send(JSON.stringify({ type: "token", token } satisfies ClientMessage));
            scheduleRenewal();
          }, report);
        },
        Math.max(0, remaining - Math.min(30_000, remaining / 5)),
      );
    };
    ws.onopen = () => {
      scheduleRenewal();
      attempt = 0;
      retryAttempt = 0;
      sentOnSocket.clear();
      firstSentOnSocket = { own: [], others: [] };
      void outgoing().then(({ transactions, firstSent }) => {
        if (socket !== ws) return unsend(firstSent);
        firstSentOnSocket = firstSent;
        const own = view.clientId;
        const clientIds = [...new Set(transactions.map((tx) => tx.clientId).filter((id) => id !== own))];
        const { replica } = view;
        const interest = scoped ? replica.interest() : undefined;
        ws.send(
          JSON.stringify({
            type: "hello",
            protocol: PROTOCOL_VERSION,
            schema: http.schemaId,
            clientId: own,
            planHash: http.planHash(),
            sinceSyncId: replica.syncId,
            knownTokens: [...replica.tokens],
            clientIds,
            ...(load === "schema" ? {} : { load }),
            ...(interest ? { interest } : {}),
          } satisfies ClientMessage),
        );
        if (transactions.length) {
          for (const tx of transactions) sentOnSocket.add(tx.clientTransactionId);
          ws.send(JSON.stringify({ type: "transactions", transactions } satisfies ClientMessage));
        }
        for (const replay of replays.values()) ws.send(JSON.stringify({ type: "interest", add: [], replay } satisfies ClientMessage));
        liveSocket = ws;
        stopped = false;
        setStatus("online");
        ready.resolve();
        // An `$action` whose sync failed is still waiting for one.
        if (syncWaiters.size) void sync().catch(report);
      }, report);
    };
    /** The `error` the server sent before closing: the close code decides, the error adds its detail. */
    let lastError: ErrorMessage | null = null;
    ws.onmessage = (event) => {
      const message = JSON.parse(String(event.data)) as ServerMessage;
      if (!SERVER_MESSAGES.has(message.type) || (message.type === "error" && !isErrorCode(message.code))) {
        failed(protocolMismatch());
        ws.close();
        return;
      }
      if (message.type === "packet") onServerPacket(message.packet);
      else if (message.type === "replay") onReplay(message);
      else if (message.type === "revalidate") {
        // The server closes the socket; the reconnect waits for the revalidation and resumes from its answer.
        void unsend(firstSentOnSocket)
          .then(() => revalidateAll())
          .catch(report);
      } else if (message.type === "reset") {
        // The server closes the socket, applying nothing it sent; the reconnect resumes from where the fresh load ends.
        void unsend(firstSentOnSocket)
          .then(() => startOver())
          .catch(report);
      } else if (message.type === "synced") {
        if (message.syncId !== null) onServerPacket({ syncId: message.syncId, actions: [] });
        barriers.get(message.id)?.(true);
        barriers.delete(message.id);
      } else if (message.type === "hello" || message.type === "session") {
        if (message.type === "hello") {
          http.limits = message.limits;
          http.versionChanged(message.compatibility, message.schema);
          if (message.compatibility === "reloadRequired") {
            failed(new SchemaOutdatedError(message.schema, http.schemaId));
            ws.close();
            return;
          }
        }
        void verifiedSession(sessionOf(message), true).catch((error) => {
          // Another viewer than the stored data's: start over (the socket resumes from scratch).
          if (error instanceof ViewerChanged) ws.close();
          else report(error);
        });
      } else if (message.code !== "SchemaUnknown") {
        lastError = message;
      }
    };
    ws.onclose = (event: { readonly code?: number }) => {
      if (renewTimer) clearTimeout(renewTimer);
      if (socket === ws) socket = null;
      if (liveSocket === ws) {
        liveSocket = null;
        endBarriers();
      }
      if (closed || stopped || status === "outdated") return;
      // The close code decides; 4205 (after `revalidate` or `reset`) and 4300 (session changed) reconnect like any other close.
      if (event.code === CLOSE_CODES.protocolMismatch) {
        const error = protocolMismatch();
        failed(error);
        return report(error);
      }
      if (event.code === CLOSE_CODES.notAllowed) {
        const error = new NotAllowedError(lastError?.permission ?? "load", lastError?.message ?? "not allowed");
        failed(error);
        return report(error);
      }
      if (event.code === CLOSE_CODES.schemaUnknown) {
        // The next socket opens once the server has this client's manifest.
        schemaRegistration = http
          .registerSchema()
          .catch(report)
          .finally(() => {
            schemaRegistration = null;
          });
      }
      if (event.code === CLOSE_CODES.unauthorized) {
        // The server ended the session: the reconnect asks for a new token.
        http.forgetLiveToken();
        report(new Error(`Unauthorized: ${lastError?.message ?? "the session ended"}`));
      }
      setStatus("offline");
      if (offline) return;
      reconnectTimer = setTimeout(() => void connect().catch(report), backoff(attempt++));
    };
    ws.onerror = () => {};
  }

  let loadedFromStorage = false;
  let followerRetryTimer: ReturnType<typeof setTimeout> | null = null;

  /** Loads local data (offline-first), or bootstraps from the network when there is none. */
  async function loadData() {
    setStatus("loading");
    const state = (await storage?.load()) ?? null;
    if (state && state.syncId !== null) {
      loadedFromStorage = true;
      storedSession = state.session;
      if (state.session !== undefined) view.setSession(state.session);
      view.restore({ rows: state.rows, tokens: state.tokens, plan: state.plan, syncId: state.syncId, outbox: state.outbox });
      for (const tx of state.outbox) journaled.set(tx.clientTransactionId, tx.baseSyncId);
      if (lazy) await storage!.refetched(state.staleModels);
      else staleModels = state.staleModels;
      ready.resolve();
      return;
    }
    if (state) {
      view.restore({ rows: {}, tokens: [], plan: null, syncId: null, outbox: state.outbox });
      for (const tx of state.outbox) journaled.set(tx.clientTransactionId, tx.baseSyncId);
    }
    // A tab that ends up a follower has no network of its own: it bootstraps here. A leader retries on failure.
    if (multiTab) await followerBootstrap(0);
  }

  /**
   * A tab without stored data downloads its own, and is ready once that's complete: it never waits for another tab,
   * which may be in the background, where browsers throttle timers to about one a minute. A failed download retries
   * with backoff while this tab is a follower; a tab that becomes the leader loads through its own sync instead.
   */
  async function followerBootstrap(attempt: number): Promise<void> {
    if (closed || role !== "follower" || view.replica.syncId !== null) return;
    const before = status;
    try {
      await bootstrap();
      // The leader's status messages say how the shared connection is; this tab's own download is done.
      if (status === "bootstrapping") setStatus(before);
      if (view.replica.syncId !== null) ready.resolve();
    } catch (error) {
      if (error instanceof SchemaOutdatedError) throw error;
      report(error);
      if (closed || role !== "follower") return;
      followerRetryTimer = setTimeout(() => {
        followerRetryTimer = null;
        void followerBootstrap(attempt + 1).catch((failure: Error) => {
          report(failure);
          ready.reject(failure);
        });
      }, backoff(attempt));
    }
  }

  async function startNetwork() {
    networkStarted = true;
    installTriggers();
    if (realtime) await connect().catch(report);
    else if (options.syncOnLoad !== false || view.replica.syncId === null) await sync().catch(report);
    else ready.resolve();
  }

  async function becomeLeader() {
    role = "leader";
    if (followerRetryTimer) clearTimeout(followerRetryTimer);
    followerRetryTimer = null;
    // Storage failing (deleted under this tab, full, hung) mustn't keep the tab off the network: it syncs without it.
    await persistAsLeader().catch(report);
    await startNetwork();
  }

  async function persistAsLeader() {
    if (storage) {
      if (!loadedFromStorage || multiTab) await storage.writeAll(view.snapshot(), { syncId: view.replica.syncId, tokens: [...view.replica.tokens], plan: view.replica.plan });
      const session = view.session;
      if (session !== undefined && !(storedSession && sameSession(storedSession, session))) {
        storedSession = session;
        await storage.setSession(session);
      }
      cleanups.push(view.onPersist((delta) => void storage.write(delta).catch(report)));
    }
  }

  cleanups.push(view.onOutboxChange(() => void journal().catch(report)));

  async function startMultiTab() {
    const { BroadcastChannel: BC, locks } = multiTab!;
    if (!locks || !BC) {
      // No Web Locks or BroadcastChannel (old browsers, tests): run as a single tab.
      role = "leader";
      return startSingle();
    }
    channel = new BC(tabName);
    const buffered: SyncPacket[] = [];
    let loaded = false;
    channel.onmessage = (event: MessageEvent<TabMessage>) => {
      const message = event.data;
      if (message.t === "packet" && role === "follower") {
        if (loaded) view.receive(message.packet);
        else buffered.push(message.packet);
      } else if (message.t === "reset" && role === "follower") {
        // The leader loads the new viewer's data and announces it.
        view.clear();
        journaled.clear();
      } else if (message.t === "snapshot" && role === "follower") {
        if (loaded && (message.tab === null || message.tab === tabId)) adopt(message.state);
      } else if (message.t === "resync" && role === "leader") announce(message.tab);
      else if (message.t === "clear") host.clearedElsewhere();
      else if (message.t === "outbox" && role === "leader") void deliver().catch(report);
      else if (message.t === "interest" && role === "leader") addInterest([], message.replays);
      else if (message.t === "replay" && role === "follower") onReplay(message.result);
      else if (message.t === "sync" && role === "leader") {
        void sync()
          .catch(report)
          .finally(() => channel?.postMessage({ t: "synced", id: message.id } satisfies TabMessage));
      } else if (message.t === "synced" && role === "follower") {
        followerSyncs.get(message.id)?.();
        followerSyncs.delete(message.id);
      } else if (message.t === "status" && role === "follower") {
        status = message.status;
        host.setStatus(message.status);
        if (message.status === "online") ready.resolve();
      }
    };
    await loadData();
    loaded = true;
    for (const packet of buffered.splice(0)) view.receive(packet);
    // Storage can lag the leader: a packet it posted before this tab listened may not be written yet.
    channel?.postMessage({ t: "resync", tab: tabId } satisfies TabMessage);
    void locks.request(tabName, async () => {
      if (closed) return;
      await becomeLeader();
      await closedSignal.promise;
    });
  }

  async function startSingle() {
    await loadData();
    await becomeLeader();
  }

  function start() {
    if (started) return;
    started = true;
    host.cleared.then(() => (closed ? undefined : multiTab ? startMultiTab() : startSingle())).catch((error: Error) => {
      report(error);
      ready.reject(error);
    });
    // Transactions made before the start are sent once the client is running.
    if (view.unconfirmed().length) onLocalTxs();
  }

  return {
    start,
    get started() {
      return started;
    },
    ready() {
      start();
      return ready.promise;
    },
    get status() {
      return status;
    },
    get role() {
      return role;
    },
    sync,
    afterSync() {
      if (closed || stopped) return Promise.resolve();
      return new Promise<void>((resolve) => syncWaiters.add({ after: pullsStarted, resolve }));
    },
    onLocalTxs,
    interest: onInterest,
    reconnectNow() {
      start();
      offline = false;
      retryAttempt = 0;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      if (retryTimer) clearTimeout(retryTimer);
      retryTimer = null;
      if (socket) socket.close();
      else if (networkStarted) void resume().catch(report);
    },
    goOffline() {
      offline = true;
      if (retryTimer) clearTimeout(retryTimer);
      retryTimer = null;
      socket?.close();
    },
    async close({ discard = false } = {}) {
      closed = true;
      for (const cleanup of cleanups.splice(0)) cleanup();
      if (reconnectTimer) clearTimeout(reconnectTimer);
      if (retryTimer) clearTimeout(retryTimer);
      if (followerRetryTimer) clearTimeout(followerRetryTimer);
      socket?.close();
      setStatus("closed");
      channel?.close();
      channel = null;
      for (const resolve of followerSyncs.values()) resolve();
      followerSyncs.clear();
      endBarriers();
      for (const waiter of syncWaiters) waiter.resolve();
      syncWaiters.clear();
      if (started && !discard) await journal().catch(() => {});
      await storage?.close().catch(() => {});
      closedSignal.resolve();
    },
  };
}

/* ------------------------------------------------------------------------------------------------
 * createDatabaseClient
 * ---------------------------------------------------------------------------------------------- */

/** Starts the client on first use in a browser; on the server (SSR) it stays inert. */
const autoStart = typeof window !== "undefined" && typeof document !== "undefined";

/**
 * The local database: your models as live, typed collections (`db.todo`), optimistic writes, undo, and
 * sync with the server. Creating it does no IO: it starts on first use in the browser, or on `$ready()`.
 *
 * ```ts
 * export const db = createDatabaseClient({ schema, storage: indexedDb() });
 * const todos = db.todo.where({ projectId }).all;
 * ```
 *
 * With `readOnly: true` the client has no write methods in its types, and writes throw.
 */
export function createDatabaseClient<S extends AnySchema, const M extends ModelsOption<S> = {}>(
  options: DatabaseClientOptions<S, M> & { readonly readOnly: true } & RegisterCheck<S, M>,
): ReadOnlyClientDb<S, M>;
export function createDatabaseClient<S extends AnySchema, const M extends ModelsOption<S> = {}>(
  options: DatabaseClientOptions<S, M> & { readonly readOnly?: false } & RegisterCheck<S, M>,
): ClientDb<S, M>;
export function createDatabaseClient<S extends AnySchema, const M extends ModelsOption<S> = {}>(options: DatabaseClientOptions<S, M> & RegisterCheck<S, M>): ClientDb<S, M> | ReadOnlyClientDb<S, M> {
  const networked = options.network !== false && !options.transport;
  if (networked && options.multiTab && !options.storage) throw new Error("multiTab needs storage: tabs share the outbox through it");
  const http = networked ? new HttpTransport(options, options.schema) : null;
  let driver: Driver | null = null;
  let status: SyncStatus = "idle";
  let statusAtom: ReactiveAtom | null = null;
  let version: SchemaCompatibility = "current";
  let versionAtom: ReactiveAtom | null = null;
  if (http) {
    http.versionChanged = (next, serverSchema) => {
      if (next === version) return;
      const first = next === "reloadRequired" && version !== "reloadRequired";
      version = next;
      versionAtom?.changed();
      if (!first) return;
      view.refuseWrites(new SchemaOutdatedError(serverSchema, options.schema.id));
      const reload = () => (globalThis as { location?: { reload(): void } }).location?.reload();
      if (options.onReloadRequired) return options.onReloadRequired({ reload });
      const confirm = (globalThis as { confirm?: (message: string) => boolean }).confirm;
      if (typeof confirm === "function" && (globalThis as { location?: unknown }).location) {
        setTimeout(() => {
          if (confirm("This app was updated. Reload now to keep working?")) reload();
        }, 0);
      }
    };
  }
  let storage: ClientStorage | null = null;
  let cleared: Promise<void> = Promise.resolve();

  const custom = options.transport;
  const view: ClientView = new ClientView(options.schema, {
    ...options,
    transport: custom
      ? {
          // A custom transport sends at once: what it sends carries its base (`WireTransaction.baseSyncId`).
          send: (batch) => {
            view.stampOutbox();
            const outbox = new Map(view.unconfirmed().map((tx) => [tx.clientTransactionId, tx]));
            custom.send(batch.map((tx) => outbox.get(tx.clientTransactionId) ?? tx));
          },
        }
      : networked
        ? { send: () => driver?.onLocalTxs() }
        : undefined,
    loader: options.loader ?? (http ? (loads: readonly LoadKey[]) => http.partial(loads) : undefined),
    query: options.query ?? (http ? (request: QueryRequest) => http.query(request) : undefined),
    forceSync: options.forceSync ?? (http ? (request: ForceSyncRequest) => http.forceSync(request) : undefined),
    revalidate: options.revalidate ?? (http ? (request: RevalidateRequest) => http.revalidate(request) : undefined),
    interest: options.interest ?? (http ? (delta: InterestDelta) => current()?.interest(delta) : undefined),
    reach: options.reach ?? (http ? () => void current()?.sync().catch((error: unknown) => host?.report(error)) : undefined),
    sync: async () => {
      await current()
        ?.sync()
        .catch((error: unknown) => host?.report(error));
    },
  } as ClientOptions<AnySchema, ModelsOption<AnySchema>>);
  if (http) {
    http.clientId = () => view.clientId;
    http.planHash = () => view.replica.plan?.hash ?? null;
  }

  const host: DriverHost | null = http
    ? {
        view,
        http,
        get storage() {
          storage ??= options.storage ? options.storage(options.schema, { load: options.load ?? "schema", report: (error) => host?.report(error) }) : null;
          return storage;
        },
        options: options as unknown as DatabaseClientOptions<AnySchema, {}>,
        setStatus(next) {
          status = next;
          statusAtom?.changed();
        },
        report(error) {
          if (error instanceof SchemaOutdatedError) host!.setStatus("outdated");
          options.onError?.(error instanceof Error ? error : new Error(String(error)));
        },
        clearedElsewhere() {
          const previous = driver;
          driver = null;
          const tabs = tabsOf(host!.options, storage);
          // Queued behind the clearing tab's wipe: the next driver loads what is left after it.
          if (tabs?.locks) cleared = Promise.resolve(tabs.locks.request(tabs.name, async () => {})).then(() => {});
          void previous?.close({ discard: true }).then(() => host!.setStatus("idle"));
          view.clear();
        },
        get cleared() {
          return cleared;
        },
      }
    : null;

  const current = (): Driver | null => {
    if (!host) return null;
    driver ??= createDriver(host);
    return driver;
  };
  const use = () => {
    if (autoStart) current()?.start();
  };

  const session: ClientSession = {
    get readOnly() {
      return options.readOnly === true || view.session?.readOnly === true;
    },
    claim<Kind extends ClaimKind>(claim: Claim<string, Kind>): ClaimValue<Kind> {
      if (!isClaim(claim)) throw new Error("db.$session.claim takes a claim from declareClaim(name)");
      const held = view.session?.claims[claim.name];
      if (claim.kind === "boolean") return (held === true) as ClaimValue<Kind>;
      return (typeof held === "string" ? held : null) as ClaimValue<Kind>;
    },
  };

  const api: Record<string, unknown> = {
    $schema: options.schema,
    $reactivity: view.reactivity,
    $view: view,
    $transaction: (fn: () => void) => view.tx(fn).handle,
    $computed: <T>(fn: () => T, equals?: (a: T, b: T) => boolean) => view.reactivity.computed(fn, equals),
    $effect: (fn: () => void) => view.reactivity.effect(fn),
    $undo: () => view.undo(),
    $onTransactionError: (listener: (rejection: TransactionRejection) => void) => view.onTransactionError(listener),
    $redo: () => view.redo(),
    $undoGroup: <T>(fn: () => T) => view.undoGroup(fn),
    $receive: (packet: SyncPacket) => view.receive(packet),
    $ingest: (model: string, rows: readonly WireRow[]) => view.ingest(model, rows),
    $markCovered: (model: string, field: string | null, key: unknown) => view.markCovered(model, field, key),
    $flush: () => view.flush(),
    $ready: () => current()?.ready() ?? Promise.resolve(),
    $sync: async () => {
      await current()?.sync();
      await view.settled();
    },
    $action: async <T>(fn: () => T | Promise<T>, actionOptions: ActionOptions<S, M> = {}): Promise<T> => {
      const { optimistic } = actionOptions;
      const preview = optimistic
        ? view.preview(() => {
            optimistic(api as unknown as ClientDb<S, M>);
          })
        : null;
      let result: T;
      try {
        result = await fn();
      } catch (error) {
        if (preview) view.discardPreview(preview);
        throw error;
      }
      const running = current();
      const synced = running
        ? await running.sync().then(
            () => true,
            (error: unknown) => {
              host?.report(error);
              return false;
            },
          )
        : true;
      if (preview && synced) view.discardPreview(preview);
      else if (preview) {
        void running!.afterSync().then(() => {
          view.discardPreview(preview);
        });
      }
      return result;
    },
    $reconnectNow: () => current()?.reconnectNow(),
    $goOffline: () => current()?.goOffline(),
    $close: async () => {
      await driver?.close();
      if (!driver) await storage?.close();
    },
    $clear: async () => {
      const previous = driver;
      driver = null;
      const store = storage ?? (options.storage ? options.storage(options.schema, { load: options.load ?? "schema", report: (error) => host?.report(error) }) : null);
      storage = null;
      const tabs = host ? tabsOf(host.options, store) : null;
      await previous?.close({ discard: true });
      view.clear();
      const wipe = async () => {
        await store?.clear();
        await store?.close();
      };
      if (tabs?.BroadcastChannel && tabs.locks) {
        // Queued before the other tabs hear `clear`: they release the lock once they stop writing, and restart after the wipe.
        const wiped = tabs.locks.request(tabs.name, wipe);
        const channel = new tabs.BroadcastChannel(tabs.name);
        channel.postMessage({ t: "clear" } satisfies TabMessage);
        channel.close();
        await wiped;
      } else await wipe();
      host?.setStatus("idle");
    },
  };
  const getters: Record<string, () => unknown> = {
    $clientId: () => view.clientId,
    $tokens: () => view.replica.tokens,
    $canUndo: () => view.canUndo,
    $canRedo: () => view.canRedo,
    $pendingCount: () => view.replica.pendingCount,
    $lastSyncId: () => view.replica.syncId,
    $session: () => session,
    $viewerId: () => view.session?.viewer?.id ?? null,
    $viewer: () => {
      const viewer = view.viewer;
      return viewer ? (view.getEntity(viewer.model, viewer.id) ?? null) : null;
    },
    $version: () => {
      (versionAtom ??= view.reactivity.atom("sync.version")).report();
      return version;
    },
    $status: () => {
      (statusAtom ??= view.reactivity.atom("sync.status")).report();
      return status;
    },
    $role: () => current()?.role ?? "leader",
  };
  for (const [key, get] of Object.entries(getters)) Object.defineProperty(api, key, { get, enumerable: true });

  for (const [name, meta] of Object.entries(options.schema.meta)) {
    if (meta.serverOnly) continue;
    const accessor = {
      get: (id: string) => (use(), view.getEntity(name, id)),
      create: (data: Record<string, unknown>) => view.create(name, data),
      query: (queryOptions: QueryOptions<object>) => (use(), view.serverQuery(name, queryOptions)),
      forceSync: (ids: readonly string[]) => view.forceSync(name, ids),
    } as Record<string, unknown>;
    // Collection members resolve to the (interned) live query of the whole model.
    for (const key of ["all", "first", "last", "count", "isEmpty", "status", "isLoading"]) {
      Object.defineProperty(accessor, key, { get: () => (use(), (view.allQuery(name) as unknown as Record<string, unknown>)[key]) });
    }
    for (const key of ["where", "orderBy", "limit", "includeArchived", "preload"]) {
      accessor[key] = (...args: unknown[]) => (use(), (view.allQuery(name) as unknown as Record<string, (...a: unknown[]) => unknown>)[key]!(...args));
    }
    accessor[Symbol.iterator as unknown as string] = () => (use(), view.allQuery(name)[Symbol.iterator]());
    Object.defineProperty(accessor, "archived", { get: () => (use(), view.allQuery(name, "only")) });
    api[name] = accessor;
  }
  return api as unknown as ClientDb<S, M>;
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
