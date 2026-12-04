import {
  completeRow,
  coverageKey,
  completeUpdate,
  Replica,
  toRowObject,
  type ChangeSet,
  type ClientEnvironment,
  type AccessPlan,
  type ForceSyncRequest,
  type ForceSyncResult,
  type InterestDelta,
  type LoadKey,
  type LoadMode,
  type LoadResult,
  type Operation,
  type PersistDelta,
  type PersistRow,
  type QueryRequest,
  type QueryResult,
  type ReplayResult,
  type ReplicaRequest,
  type RevalidateRequest,
  type RevalidateResult,
  type RowData,
  type RowState,
  type SessionState,
  type SessionViewer,
  type SyncPacket,
  type TrackedLoad,
  type TransactionRejection,
  type WireRow,
  type WireTransaction,
  parseWhere,
  isOrderable,
} from "@clientdb/core";
import { generateId, type AnySchema, type ModelMeta } from "@clientdb/schema";
import { EntityBase, instantiate, Model, type EntityHost } from "./entity";
import { narrowSpec, Query, specKey, type QueryHost, type QuerySpec } from "./query";
import { signals, type ReactiveAtom, type Reactivity } from "./reactivity";
import { ServerQueryState, type QueryRequestBase, type ServerQueryHost } from "./serverQuery";
import type { Transport } from "./protocol";
import type { Collection, CollectionStatus, DeleteResult, ForceSyncOutcome, ModelsOption, QueryOptions, TransactionHandle, UndoResult } from "./types";

export interface ClientOptions<S extends AnySchema, M extends ModelsOption<S>> {
  readonly schema: S;
  readonly models?: M;
  readonly reactivity?: Reactivity;
  readonly transport?: Transport;
  readonly clientId?: string;
  readonly autoSave?: false | "microtask";
  readonly undoLimit?: number;
  readonly onTransactionError?: (rejection: TransactionRejection) => void;
  /** A client that only reads: every write throws before anything changes. */
  readonly readOnly?: boolean;
  /**
   * How much the client downloads up front (default `"schema"`: the schema's eager models). `"lazy"`: nothing;
   * every model loads when it is read, like a lazy one, and the client keeps only rows it loaded (an admin panel over
   * every customer, say). `"all"`: every model the session can read, like an eager one (a customer's own data, for
   * offline use). The server refuses a mode its session doesn't allow (`NotAllowedError`).
   */
  readonly load?: LoadMode;
  /**
   * Fetches the rows of lazy models: one call per batch of load keys read in the same tick. Wired to
   * `POST …/partial` by the database client. The requested load keys count as complete once it resolves,
   * together with the result's `covered` ones.
   */
  readonly loader?: (loads: readonly LoadKey[]) => Promise<LoadResult>;
  /** Answers server queries (`db.user.query(…)`), one page per call. Wired to `POST …/query` by the database client. */
  readonly query?: (request: QueryRequest) => Promise<QueryResult>;
  /** Reads rows again (`forceSync()`). Wired to `POST …/force-sync` by the database client. */
  readonly forceSync?: (request: ForceSyncRequest) => Promise<ForceSyncResult>;
  /** Answers the revalidations the replica asks for. Wired to `POST …/revalidate` by the database client. */
  readonly revalidate?: (request: RevalidateRequest) => Promise<RevalidateResult>;
  /** Addresses the stream should now send changes of, and replays of what they received behind it (lazy models). */
  readonly interest?: (delta: InterestDelta) => void;
  /**
   * Brings the stream to `stamp` (a barrier on the socket, or a pull), so an answer read there can apply: an answer
   * applied ahead of the stream would hide transitions the stream has yet to deliver.
   */
  readonly reach?: (stamp: number) => void;
  /** Brings the device up to date after a `forceSync` (`db.$sync()`); resolves even when that sync fails. */
  readonly sync?: () => Promise<void>;
  /**
   * Keep at most `maxRows` rows in memory: past it, the loads used longest ago (a customer and their eager children,
   * a search's pages) are dropped whole, and collections that held them read as not complete until read again.
   * Loads that something observes (a collection, a server query, or an entity read with `get(id)`), eager models and
   * rows with unsent writes stay.
   */
  readonly eviction?: { readonly maxRows: number };
  /** Clock and id source (tests). */
  readonly environment?: ClientEnvironment;
}

const defaultEnvironment: ClientEnvironment = { now: () => Date.now(), newId: () => generateId() };

class Handle implements TransactionHandle {
  status: TransactionHandle["status"] = "pending";
  rejection: TransactionRejection | null = null;
  readonly sent: Promise<void>;
  private readonly confirmedPromise: Promise<void>;
  /** Someone awaited (or chained onto) `confirmed`: they handle a rejection themselves. */
  observed = false;
  resolveSent!: () => void;
  resolveConfirmed!: () => void;
  rejectConfirmed!: (error: Error) => void;

  constructor(readonly id: string) {
    this.sent = new Promise((resolve) => (this.resolveSent = resolve));
    this.confirmedPromise = new Promise((resolve, reject) => {
      this.resolveConfirmed = resolve;
      this.rejectConfirmed = reject;
    });
    this.confirmedPromise.catch(() => {});
  }

  get confirmed(): Promise<void> {
    this.observed = true;
    return this.confirmedPromise;
  }

  settle(rejection: TransactionRejection | null) {
    this.resolveSent();
    if (rejection) {
      this.status = "rejected";
      this.rejection = rejection;
      this.rejectConfirmed(new TransactionError(rejection));
    } else {
      this.status = "confirmed";
      this.resolveConfirmed();
    }
  }
}

/** A write on a read-only client: `createDatabaseClient({ readOnly: true })`, or a session the server marks read-only. */
export class ReadOnlyError extends Error {
  override name = "ReadOnlyError";
}

export class TransactionError extends Error {
  constructor(readonly rejection: TransactionRejection) {
    super(`${rejection.code}: ${rejection.message}`);
  }
}

/** Per-row view state, kept in `RowState.slot`. */
interface Slot {
  entity?: object;
  /** Field atoms, then `archived`, then `dirty`. */
  atoms?: (ReactiveAtom | undefined)[];
  /** Reported by `get(id)` with eviction on, so a row read but none of its fields counts as observed. */
  observer?: ReactiveAtom;
  /** With eviction on: how many of the row's atoms are observed. */
  observedAtoms?: number;
}

interface ModelQueries {
  readonly all: Set<Query<object>>;
  /** field → key → queries sourced from that bucket. */
  readonly buckets: Map<number, Map<unknown, Set<Query<object>>>>;
}

/**
 * The reactive view over a `Replica`: entities, live queries, transaction handles and atoms, all
 * driven by the change sets the replica returns.
 */
let warnedMismatch = false;

export class ClientView implements EntityHost, QueryHost, ServerQueryHost {
  readonly replica: Replica;
  readonly reactivity: Reactivity;
  /** The session the server verified (`undefined` until the server has answered). */
  private verifiedSession: SessionState | undefined = undefined;
  private sessionAtom: ReactiveAtom | undefined;
  private readonly environment: ClientEnvironment;
  private readonly classes: Record<string, new () => object> = {};
  private readonly membership = new Map<string, ReactiveAtom>();
  private readonly queries = new Map<string, ModelQueries>();
  private readonly interned = new Map<string, Query<object>>();
  private sweepScheduled = false;
  private readonly coverageAtoms = new Map<string, ReactiveAtom>();
  private readonly loading = new Map<string, Promise<void>>();
  private readonly pendingCoverage = new Map<string, { load: LoadKey; done: { promise: Promise<void>; resolve(): void; reject(error: unknown): void } }>();
  private readonly failedCoverage = new Set<string>();
  private coverageFlushScheduled = false;
  private readonly serverQueries = new Map<string, ServerQueryState<object>>();
  private readonly activeServerQueries = new Set<ServerQueryState<object>>();
  /** Coverage key → observed collections that read through it (they keep their loads from eviction). */
  private readonly observedCoverage = new Map<string, number>();
  /** `clear()` calls so far: answers to requests made before the last one are discarded. */
  private clears = 0;
  /** Reported by every observed read of a lazy collection or a missing row: changed when the viewer's tokens change, so those reads run again and fetch what the new tokens allow. */
  private accessAtom: ReactiveAtom | undefined;
  /** Answers waiting for the stream to reach their stamp. */
  private readonly positionWaiters = new Set<{ readonly stamp: number; readonly resolve: () => void }>();
  /** Waiting for a full revalidation to land. */
  private revalidatedWaiters: (() => void)[] = [];
  /** Revalidations that failed in a row: the next retry waits longer. */
  private revalidationFailures = 0;
  /** Loads and revalidations in flight, and who waits for none to be. */
  private busy = 0;
  private settledWaiters: (() => void)[] = [];
  /** Rows with an observed atom (a field, `archived`, `dirty`, or `get(id)`): they keep the loads holding them from eviction. */
  private readonly observedRows = new Set<RowState>();
  private readonly handles = new Map<string, Handle>();
  private readonly sent = new Set<string>();
  private flushScheduled = false;
  private readonly autoSaveRows = new Set<RowState>();
  private openHandle: Handle | null = null;
  /** The open transaction is a preview: writes skip the read-only check. */
  private previewing = false;
  private readonly persistListeners = new Set<(delta: PersistDelta) => void>();
  private readonly rejectionListeners = new Set<(rejection: TransactionRejection) => void>();
  private readonly outboxListeners = new Set<() => void>();
  private undoAtom: ReactiveAtom | undefined;

  constructor(
    readonly schema: AnySchema,
    private readonly options: ClientOptions<AnySchema, ModelsOption<AnySchema>>,
  ) {
    this.reactivity = options.reactivity ?? signals;
    const environment = options.environment ?? defaultEnvironment;
    this.environment = { now: () => environment.now(), newId: () => environment.newId() };
    this.replica = new Replica(schema, {
      clientId: options.clientId ?? generateId(),
      ...(options.undoLimit ? { undoLimit: options.undoLimit } : {}),
      ...(options.load ? { load: options.load } : {}),
      ...(options.eviction ? { trackLoads: true } : {}),
    });
    if (options.eviction && !(options.eviction.maxRows > 0)) throw new Error("eviction.maxRows must be a positive number");
    if (options.eviction && options.load === "all") throw new Error('load: "all" keeps every model whole, so nothing could be evicted: drop eviction, or load lazily');
    for (const meta of Object.values(schema.meta)) {
      if (meta.name.startsWith("$")) throw new Error(`Model name "${meta.name}": names starting with $ are reserved for client members`);
      if (meta.serverOnly) continue;
      const base = Model(schema, meta.name as never);
      const custom = (options.models as Record<string, new () => object> | undefined)?.[meta.name];
      if (custom && !(custom.prototype instanceof base)) throw new Error(`Custom class for "${meta.name}" must extend Model(schema, "${meta.name}")`);
      this.classes[meta.name] = custom ?? base;
    }
  }

  get clientId() {
    return this.replica.clientId;
  }

  get session(): SessionState | undefined {
    if (this.reactivity.isTracking()) (this.sessionAtom ??= this.reactivity.atom("session")).report();
    return this.verifiedSession;
  }

  /** The viewer the server verified (`undefined` until the server has answered; `null` = anonymous). */
  get viewer(): SessionViewer | undefined {
    return this.session?.viewer;
  }

  get viewerId(): string | null {
    return this.verifiedSession?.viewer?.id ?? null;
  }

  /** Records the session the server verified (viewer, claims, read-only). */
  setSession(session: SessionState) {
    if (this.verifiedSession && sameSession(this.verifiedSession, session)) return;
    this.verifiedSession = { viewer: session.viewer, claims: [...session.claims], readOnly: session.readOnly };
    this.sessionAtom?.changed();
  }

  /** Forgets all local state (see `Replica.clear`); pending transactions settle as `AccessLost`. */
  clear() {
    this.clears++;
    this.replica.clear();
    for (const [key, query] of this.serverQueries) {
      query.reset();
      if (!query.isActive) this.serverQueries.delete(key);
    }
    this.sent.clear();
    this.flushChanges();
    for (const waiter of this.positionWaiters) waiter.resolve();
    this.positionWaiters.clear();
    this.verifiedSession = undefined;
    this.sessionAtom?.changed();
    this.undoAtom?.changed();
  }

  /* --------------------------------------------------------------------------------------------
   * Change sets → atoms, queries, handles, listeners
   * ------------------------------------------------------------------------------------------ */

  private releasePositionWaiters() {
    const cursor = this.replica.cursor;
    for (const waiter of this.positionWaiters) {
      if (waiter.stamp > cursor) continue;
      this.positionWaiters.delete(waiter);
      waiter.resolve();
    }
  }

  /** Applies whatever the replica changed since the last call. */
  flushChanges() {
    const changes = this.replica.take();
    // A barrier can move the cursor without changing a row: answers waiting for that position apply now.
    this.releasePositionWaiters();
    if (
      changes.rows.length === 0 &&
      changes.resets.length === 0 &&
      changes.settled.length === 0 &&
      changes.drafts.length === 0 &&
      changes.coverage.length === 0 &&
      !changes.tokens &&
      changes.requests.length === 0 &&
      !changes.interest &&
      !changes.persist
    )
      return;
    this.reactivity.batch(() => this.apply(changes));
    this.releasePositionWaiters();
    if (!this.replica.awaitingFull && this.revalidatedWaiters.length) for (const resolve of this.revalidatedWaiters.splice(0)) resolve();
  }

  private apply(changes: ChangeSet) {
    const perQuery = new Map<Query<object>, { row: RowState; prevData: readonly unknown[] }[]>();
    const membership = new Set<string>(changes.resets);
    for (const change of changes.rows) {
      const { row } = change;
      const slot = row.slot as Slot | undefined;
      const atoms = slot?.atoms;
      const width = row.table.meta.fieldNames.length;
      if (atoms) {
        for (let i = 0; i < width; i++) if (!Object.is(change.prevData[i], row.data[i])) atoms[i]?.changed();
        if (change.prevArchived !== row.archived) atoms[width]?.changed();
      }
      if (change.prevVisible !== row.visible) membership.add(row.model);
      const queries = this.queries.get(row.model);
      if (!queries) continue;
      const add = (q: Query<object>) => {
        let list = perQuery.get(q);
        if (!list) perQuery.set(q, (list = []));
        list.push({ row, prevData: change.prevData });
      };
      for (const q of queries.all) add(q);
      for (const [field, byKey] of queries.buckets) {
        const before = byKey.get(change.prevData[field]);
        if (before) for (const q of before) add(q);
        if (!Object.is(change.prevData[field], row.data[field])) {
          const after = byKey.get(row.data[field]);
          if (after) for (const q of after) add(q);
        }
      }
    }
    for (const model of changes.resets) {
      const queries = this.queries.get(model);
      if (!queries) continue;
      for (const q of queries.all) perQuery.delete(q), q.reset();
      for (const byKey of queries.buckets.values()) for (const set of byKey.values()) for (const q of set) perQuery.delete(q), q.reset();
    }
    for (const [q, list] of perQuery) {
      // Coalesced change sets: with several changes to a sorted query, neighbours may already hold new
      // sort keys, so positions found by binary search would be unreliable. Rebuild instead.
      if (list.length > 1 && q.spec.sort.length) q.reset();
      else for (const { row, prevData } of list) q.onRow(row, prevData);
    }
    for (const model of membership) this.membership.get(model)?.changed();
    for (const row of changes.drafts) {
      const atoms = (row.slot as Slot | undefined)?.atoms;
      atoms?.[row.table.meta.fieldNames.length + 1]?.changed();
    }
    for (const key of changes.coverage) this.coverageAtoms.get(key)?.changed();
    if (changes.tokens) {
      this.failedCoverage.clear();
      this.accessAtom?.changed();
      for (const query of this.serverQueries.values()) query.invalidate();
    }
    for (const { transactionId, rejection } of changes.settled) {
      const handle = this.handles.get(transactionId);
      this.handles.delete(transactionId);
      this.sent.delete(transactionId);
      handle?.settle(rejection);
      if (rejection) this.reportRejection(rejection, handle);
    }
    if (changes.settled.length) this.undoAtom?.changed();
    for (const request of changes.requests) void this.track(this.revalidate(request));
    if (changes.interest) this.options.interest?.(changes.interest);
    if (changes.persist) for (const listener of this.persistListeners) listener(changes.persist);
    if (changes.settled.length) this.emitOutbox();
  }

  /** Listens to every rejected transaction (`db.$onTransactionError`); returns an unsubscribe function. */
  onTransactionError(listener: (rejection: TransactionRejection) => void): () => void {
    this.rejectionListeners.add(listener);
    return () => this.rejectionListeners.delete(listener);
  }

  /**
   * Rejections are never silent: with no `onTransactionError` handler or listener, and nobody awaiting
   * `confirmed`, they are logged (always in development; `Forbidden`/`Validation`/`Stale`/`AccessLost` in production too).
   */
  private reportRejection(rejection: TransactionRejection, handle: Handle | undefined) {
    this.options.onTransactionError?.(rejection);
    for (const listener of this.rejectionListeners) listener(rejection);
    if (this.options.onTransactionError || this.rejectionListeners.size || handle?.observed) return;
    const production = typeof process !== "undefined" && process.env?.NODE_ENV === "production";
    if (production && rejection.code !== "Forbidden" && rejection.code !== "Validation" && rejection.code !== "Stale" && rejection.code !== "AccessLost") return;
    const by = rejection.code === "AccessLost" ? "this device" : "the server";
    console.warn(`clientdb: ${by} rejected a transaction (${rejection.code}: ${rejection.message}); its optimistic changes were undone.`);
  }

  private atomFor(row: RowState, index: number, label: string): ReactiveAtom {
    const slot = (row.slot ??= {}) as Slot;
    const atoms = (slot.atoms ??= []);
    return (atoms[index] ??= this.rowAtom(row, label));
  }

  private rowAtom(row: RowState, label: string): ReactiveAtom {
    const name = `${row.model}#${row.id}.${label}`;
    if (!this.options.eviction) return this.reactivity.atom(name);
    const slot = row.slot as Slot;
    return this.reactivity.atom(name, {
      onObserved: () => {
        slot.observedAtoms = (slot.observedAtoms ?? 0) + 1;
        if (slot.observedAtoms === 1) this.observedRows.add(row);
      },
      onUnobserved: () => {
        slot.observedAtoms! -= 1;
        if (slot.observedAtoms === 0) this.observedRows.delete(row);
      },
    });
  }

  private reportMembership(model: string) {
    if (!this.reactivity.isTracking()) return;
    let atom = this.membership.get(model);
    if (!atom) this.membership.set(model, (atom = this.reactivity.atom(`${model}.members`)));
    atom.report();
  }

  /* --------------------------------------------------------------------------------------------
   * Entity host
   * ------------------------------------------------------------------------------------------ */

  entityFor(row: RowState): object {
    const slot = (row.slot ??= {}) as Slot;
    return (slot.entity ??= instantiate(this.classes[row.model]!, this, row));
  }

  readField(row: RowState, field: number): unknown {
    if (this.reactivity.isTracking()) this.atomFor(row, field, row.table.meta.fieldNames[field]!).report();
    else if (this.reactivity !== signals && signals.isTracking()) warnReactivityMismatch(this.reactivity.name);
    return row.data[field];
  }

  getEntity(model: string, id: string): object | undefined {
    const table = this.replica.tables[model];
    if (!table) throw new Error(`Unknown model "${model}"`);
    const row = table.rows.get(id);
    if (!row?.visible) {
      this.reportMembership(model);
      if (!row) this.requestCoverage(model, "id", id);
      return undefined;
    }
    if (this.options.eviction) {
      this.replica.touchRow(row);
      if (this.reactivity.isTracking()) this.rowObserver(row).report();
    }
    return this.entityFor(row);
  }

  private rowObserver(row: RowState): ReactiveAtom {
    const slot = (row.slot ??= {}) as Slot;
    return (slot.observer ??= this.rowAtom(row, "observed"));
  }

  isDeleted(row: RowState): boolean {
    this.reportMembership(row.model);
    return !row.visible || row.table.rows.get(row.id) !== row;
  }

  isArchived(row: RowState): boolean {
    if (this.reactivity.isTracking()) this.atomFor(row, row.table.meta.fieldNames.length, "archived").report();
    return row.archived;
  }

  isDirty(row: RowState): boolean {
    if (this.reactivity.isTracking()) this.atomFor(row, row.table.meta.fieldNames.length + 1, "dirty").report();
    return row.draft !== undefined;
  }

  dirtyFields(row: RowState): string[] {
    this.isDirty(row);
    const stamped = row.table.meta.updatedAtFields;
    return this.replica.draftFields(row).filter((field) => !stamped.includes(field));
  }

  toJSON(row: RowState): RowData {
    return toRowObject(row.table.meta, row.data);
  }

  inverseCollection(model: string, relation: string, id: string): Collection<object> {
    const inverse = this.schema.meta[model]!.inverse[relation]!;
    const source = this.replica.table(inverse.source);
    return this.query({ model: inverse.source, bucket: { field: source.meta.fieldIndex[inverse.fk]!, key: id }, conditions: [], sort: [], limit: null, archived: "exclude" });
  }

  /* --------------------------------------------------------------------------------------------
   * Queries
   * ------------------------------------------------------------------------------------------ */

  allQuery(model: string, archived: QuerySpec["archived"] = "exclude"): Query<object> {
    return this.query({ model, bucket: null, conditions: [], sort: [], limit: null, archived });
  }

  /** Interned by spec while observed (or until the end of the current task), then released. */
  query(spec: QuerySpec): Query<object> {
    const key = specKey(spec);
    let query = this.interned.get(key);
    if (!query) {
      query = new Query(this, this.replica.table(spec.model), spec, key);
      this.interned.set(key, query);
      this.scheduleSweep();
    }
    return query;
  }

  private scheduleSweep() {
    if (this.sweepScheduled) return;
    this.sweepScheduled = true;
    setTimeout(() => {
      this.sweepScheduled = false;
      for (const [key, q] of this.interned) if (!q.isActive) this.interned.delete(key);
    }, 0);
  }

  activate(query: Query<object>) {
    let queries = this.queries.get(query.spec.model);
    if (!queries) this.queries.set(query.spec.model, (queries = { all: new Set(), buckets: new Map() }));
    const bucket = query.spec.bucket;
    if (!bucket) queries.all.add(query);
    else {
      let byKey = queries.buckets.get(bucket.field);
      if (!byKey) queries.buckets.set(bucket.field, (byKey = new Map()));
      let set = byKey.get(bucket.key);
      if (!set) byKey.set(bucket.key, (set = new Set()));
      set.add(query);
    }
    this.interned.set(query.key, query);
    if (this.options.eviction) this.observeCoverage(query, 1);
  }

  deactivate(query: Query<object>) {
    const queries = this.queries.get(query.spec.model);
    const bucket = query.spec.bucket;
    if (queries && !bucket) queries.all.delete(query);
    else if (queries && bucket) {
      const byKey = queries.buckets.get(bucket.field);
      const set = byKey?.get(bucket.key);
      set?.delete(query);
      if (set?.size === 0) byKey!.delete(bucket.key);
    }
    if (this.interned.get(query.key) === query) this.interned.delete(query.key);
    if (this.options.eviction) this.observeCoverage(query, -1);
  }

  coverageStatus(model: string, field: string | null, key: unknown): CollectionStatus {
    const coverage = this.replica.coverageOf(this.schema.meta[model]!, field, key);
    if (!coverage) return "complete";
    const coverageId = coverageKey(coverage.model, coverage.field, coverage.key);
    const whole = coverageKey(model, null, null);
    if (this.reactivity.isTracking()) {
      this.coverageAtom(coverageId).report();
      if (coverageId !== whole) this.coverageAtom(whole).report();
    }
    if (this.replica.isCovered(model, field, key)) return "complete";
    return this.loading.has(coverageId) || this.pendingCoverage.has(coverageId) ? "loading" : "partial";
  }

  private coverageAtom(coverageId: string): ReactiveAtom {
    let atom = this.coverageAtoms.get(coverageId);
    if (!atom) this.coverageAtoms.set(coverageId, (atom = this.reactivity.atom(`coverage:${coverageId}`)));
    return atom;
  }

  /**
   * A collection that isn't fully on the device was read: fetch it. Requests made in the same tick go
   * out as one batch, and each coverage is fetched once (a failed one only again through `preload()`).
   */
  requestCoverage(model: string, field: string | null, key: unknown): void {
    if (!this.options.loader) return;
    const coverage = this.replica.coverageOf(this.schema.meta[model]!, field, key);
    if (!coverage) return;
    if (this.reactivity.isTracking()) (this.accessAtom ??= this.reactivity.atom("access")).report();
    if (this.replica.isCovered(model, field, key)) {
      if (this.options.eviction) this.replica.touchCoverage(model, field, key);
      return;
    }
    const coverageId = coverageKey(coverage.model, coverage.field, coverage.key);
    if (this.loading.has(coverageId) || this.pendingCoverage.has(coverageId) || this.failedCoverage.has(coverageId)) return;
    this.queueCoverage(coverageId, coverage);
  }

  /** `preload()`: fetches the coverage now (batched with this tick's other requests) and resolves when it's on the device. */
  loadCoverage(model: string, field: string | null, key: unknown): Promise<void> {
    if (!this.options.loader || this.replica.isCovered(model, field, key)) return Promise.resolve();
    const coverage = this.replica.coverageOf(this.schema.meta[model]!, field, key)!;
    const coverageId = coverageKey(coverage.model, coverage.field, coverage.key);
    const existing = this.loading.get(coverageId) ?? this.pendingCoverage.get(coverageId)?.done.promise;
    if (existing) return existing;
    this.failedCoverage.delete(coverageId);
    return this.queueCoverage(coverageId, coverage);
  }

  private queueCoverage(coverageId: string, load: LoadKey): Promise<void> {
    let resolve!: () => void;
    let reject!: (error: unknown) => void;
    const promise = new Promise<void>((res, rej) => ((resolve = res), (reject = rej)));
    promise.catch(() => {});
    this.pendingCoverage.set(coverageId, { load, done: { promise, resolve, reject } });
    if (!this.coverageFlushScheduled) {
      this.coverageFlushScheduled = true;
      // Reads happen during renders and derivations: fetch (and change loading state) after them.
      queueMicrotask(() => this.flushCoverage());
    }
    return promise;
  }

  private flushCoverage() {
    this.coverageFlushScheduled = false;
    const batch = [...this.pendingCoverage.entries()];
    this.pendingCoverage.clear();
    if (batch.length === 0) return;
    const request = this.track(this.fetchLoads(batch.map(([, entry]) => entry.load)));
    for (const [coverageId, entry] of batch) {
      const done = request
        .then(() => entry.done.resolve())
        .catch((error: unknown) => {
          this.failedCoverage.add(coverageId);
          entry.done.reject(error);
        })
        .finally(() => {
          this.loading.delete(coverageId);
          this.coverageAtoms.get(coverageId)?.changed();
        });
      const settled = done.then(() => entry.done.promise);
      settled.catch(() => {});
      this.loading.set(coverageId, settled);
    }
    this.reactivity.batch(() => {
      for (const [coverageId] of batch) this.coverageAtoms.get(coverageId)?.changed();
    });
  }

  /**
   * Runs the loader; its rows and load keys (the requested ones and the cascade's) are applied once the stream reached
   * the answer's stamp. An answer the replica can't apply (read before the viewer's tokens changed, or under another
   * plan) is asked again.
   */
  private async fetchLoads(loads: readonly LoadKey[]): Promise<void> {
    const clears = this.clears;
    const askedAt = this.replica.requestGeneration;
    const result = await this.options.loader!(loads);
    if (!(await this.reached(result.stamp, clears))) return;
    const outcome = this.replica.finishLoad({ ...result, covered: [...loads, ...result.covered] }, { askedAt });
    if (outcome.retry) {
      this.flushChanges();
      await this.revalidated();
      return this.fetchLoads(loads);
    }
    this.evict(outcome.load);
    this.flushChanges();
  }

  /**
   * Waits for the stream to reach `stamp`; false when the replica was cleared meanwhile (the answer may hold another
   * viewer's rows).
   */
  private async reached(stamp: number, clears: number): Promise<boolean> {
    if (clears !== this.clears) return false;
    if (stamp > this.replica.cursor && this.options.reach && !this.replica.awaitingFull) {
      await new Promise<void>((resolve) => {
        this.positionWaiters.add({ stamp, resolve });
        this.options.reach!(stamp);
      });
    }
    return clears === this.clears;
  }

  private async track<T>(work: Promise<T>): Promise<T> {
    this.busy++;
    try {
      return await work;
    } finally {
      if (--this.busy === 0 && this.settledWaiters.length) for (const resolve of this.settledWaiters.splice(0)) resolve();
    }
  }

  /** Resolves once no load or revalidation is in flight (tests: the server's answers to what the stream started are applied). */
  settled(): Promise<void> {
    if (this.busy === 0) return Promise.resolve();
    return new Promise((resolve) => this.settledWaiters.push(resolve));
  }

  /** Resolves once no full revalidation is pending. */
  private revalidated(): Promise<void> {
    if (!this.replica.awaitingFull) return Promise.resolve();
    return new Promise((resolve) => this.revalidatedWaiters.push(resolve));
  }

  /** Sends a revalidation the replica asked for and applies its answer; a failed one is asked again after a delay. */
  private async revalidate({ id, request }: ReplicaRequest): Promise<void> {
    if (!this.options.revalidate) return;
    const clears = this.clears;
    let result: RevalidateResult;
    try {
      result = await this.options.revalidate(request);
    } catch {
      if (clears !== this.clears) return;
      const delay = Math.min(30_000, 250 * 2 ** this.revalidationFailures++);
      setTimeout(() => {
        if (clears !== this.clears) return;
        this.replica.retry(id);
        this.flushChanges();
      }, delay);
      return;
    }
    this.revalidationFailures = 0;
    if (!(await this.reached(result.stamp, clears))) return;
    this.replica.answer(id, result);
    this.flushChanges();
  }

  /** The server can't catch the stream up (its log was pruned past it): reads everything held again, then resumes. */
  revalidateAll(): Promise<void> {
    this.replica.requestFullRevalidation(true);
    this.flushChanges();
    return this.revalidated();
  }

  /** The session's tokens and access plan (a bootstrap's `meta`). */
  setAccess(access: { readonly tokens: readonly string[]; readonly planHash: string; readonly plan?: AccessPlan | undefined }) {
    this.replica.setAccess(access);
    this.flushChanges();
  }

  /** The stream reached `syncId` (a barrier's answer). */
  advance(syncId: string | null) {
    if (syncId === null) return;
    this.replica.advance(syncId);
    this.flushChanges();
  }

  /** The answer to a replay the replica asked for. */
  applyReplay(result: ReplayResult) {
    this.replica.applyReplay(result);
    this.flushChanges();
  }

  /* --------------------------------------------------------------------------------------------
   * Server queries
   * ------------------------------------------------------------------------------------------ */

  get canQuery(): boolean {
    return this.options.query !== undefined;
  }

  /** `db.model.query(…)`: interned by request for the client's lifetime (unless evicted while unobserved). */
  serverQuery(model: string, options: QueryOptions<object>): ServerQueryState<object> {
    const meta = this.schema.meta[model]!;
    if (!Number.isInteger(options.limit) || options.limit < 1) throw new Error(`query on ${model}: limit must be a positive integer`);
    const conditions = parseWhere(meta, (options.where ?? {}) as Readonly<Record<string, unknown>>);
    let orderBy: QueryRequestBase["orderBy"] = null;
    if (options.orderBy) {
      const [field, direction] = options.orderBy as readonly [string, string];
      const index = meta.fieldIndex[field];
      if (index === undefined) throw new Error(`Unknown field "${field}" on ${model}`);
      if (!isOrderable(meta.fields[field]!.kind)) throw new Error(`query on ${model}: cannot order by ${field}`);
      if (direction !== "asc" && direction !== "desc") throw new Error(`query on ${model}: direction must be "asc" or "desc"`);
      orderBy = [field, direction];
    }
    const request: QueryRequestBase = { model, where: conditions, orderBy, limit: options.limit };
    const key = JSON.stringify(request);
    let query = this.serverQueries.get(key);
    if (!query) {
      const table = this.replica.table(model);
      const sort = orderBy ? [{ field: meta.fieldIndex[orderBy[0]]!, desc: orderBy[1] === "desc" }] : [{ field: 0, desc: false }];
      const spec = narrowSpec(table, { model, bucket: null, conditions: [], sort, limit: null, archived: "exclude" }, conditions);
      query = new ServerQueryState(this, this.query(spec), request, key);
      this.serverQueries.set(key, query);
    }
    return query;
  }

  /** One page; asked again when the replica can't apply it (see `fetchLoads`). */
  async runQuery(request: QueryRequest, into: number | null): Promise<{ result: QueryResult; load: number | null }> {
    const clears = this.clears;
    const askedAt = this.replica.requestGeneration;
    const result = await this.options.query!(request);
    if (!(await this.reached(result.stamp, clears))) return { result, load: null };
    const outcome = this.replica.finishLoad(result, into === null ? { askedAt } : { into, askedAt });
    if (outcome.retry) {
      this.flushChanges();
      await this.revalidated();
      return this.runQuery(request, into);
    }
    this.evict(outcome.load);
    this.flushChanges();
    return { result, load: outcome.load };
  }

  touchLoad(load: number) {
    this.replica.touchLoad(load);
  }

  activateServerQuery(query: ServerQueryState<object>) {
    this.activeServerQueries.add(query);
  }

  deactivateServerQuery(query: ServerQueryState<object>) {
    this.activeServerQueries.delete(query);
  }

  /* --------------------------------------------------------------------------------------------
   * Force sync
   * ------------------------------------------------------------------------------------------ */

  /**
   * Reads rows of `model` (and their eager-relation children) again from the server and applies the answer as a
   * revalidation of those rows: requested ids it doesn't return are dropped.
   */
  async forceSync(model: string, ids: readonly string[]): Promise<ForceSyncOutcome> {
    if (!this.options.forceSync) throw new Error("forceSync needs a server: this client has no network");
    const clears = this.clears;
    const askedAt = this.replica.requestGeneration;
    const result = await this.options.forceSync({ model, ids });
    if (await this.reached(result.stamp, clears)) {
      const outcome = this.replica.finishLoad(result, { ids: { model, ids }, askedAt });
      if (outcome.retry) {
        this.flushChanges();
        await this.revalidated();
        return this.forceSync(model, ids);
      }
      this.evict(outcome.load);
      this.flushChanges();
    }
    return { missing: result.missing };
  }

  /* --------------------------------------------------------------------------------------------
   * Eviction
   * ------------------------------------------------------------------------------------------ */

  private observeCoverage(query: Query<object>, delta: 1 | -1) {
    const bucket = query.spec.bucket;
    const meta = this.schema.meta[query.spec.model]!;
    const coverage = this.replica.coverageOf(meta, bucket ? meta.fieldNames[bucket.field]! : null, bucket?.key ?? null);
    if (!coverage) return;
    const coverageId = coverageKey(coverage.model, coverage.field, coverage.key);
    const count = (this.observedCoverage.get(coverageId) ?? 0) + delta;
    if (count > 0) this.observedCoverage.set(coverageId, count);
    else this.observedCoverage.delete(coverageId);
  }

  /**
   * The loads something observes: an observed server query's pages, and every load holding a row an observed
   * collection shows or whose atoms are observed (a component reading its fields, or `get(id)`).
   */
  private observedLoads(): Set<number> {
    const observed = new Set<number>();
    for (const query of this.activeServerQueries) if (query.load !== null) observed.add(query.load);
    const holdRow = (row: RowState) => {
      for (const id of this.replica.loadsHolding(row)) observed.add(id);
    };
    for (const row of this.observedRows) holdRow(row);
    for (const queries of this.queries.values()) {
      for (const query of queries.all) for (const row of query.shownRows()) holdRow(row);
      for (const byKey of queries.buckets.values()) {
        for (const bucket of byKey.values()) for (const query of bucket) for (const row of query.shownRows()) holdRow(row);
      }
    }
    return observed;
  }

  /** Over `eviction.maxRows`: drops the loads used longest ago that nothing observes (`keep`: the one just applied). */
  private evict(keep: number | null) {
    const maxRows = this.options.eviction?.maxRows;
    if (maxRows === undefined || this.replica.rowCount <= maxRows) return;
    const observed = this.observedLoads();
    const isObserved = (load: TrackedLoad) => observed.has(load.id) || [...load.keys].some((coverageId) => this.observedCoverage.has(coverageId));
    const evicted = new Set(this.replica.evict(maxRows, (load) => load.id === keep || isObserved(load)));
    if (evicted.size === 0) return;
    for (const [key, query] of this.serverQueries) {
      if (query.load === null || !evicted.has(query.load)) continue;
      query.reset();
      if (!query.isActive) this.serverQueries.delete(key);
    }
  }

  markCovered(model: string, field: string | null, key: unknown) {
    this.replica.markCovered(model, field, key);
    this.flushChanges();
  }

  /** Load keys a bootstrap delivered completely (its eager-relation cascade). */
  markLoaded(loads: readonly LoadKey[]) {
    for (const load of loads) this.replica.markCovered(load.model, load.field, load.key);
    this.flushChanges();
  }

  /* --------------------------------------------------------------------------------------------
   * Writes
   * ------------------------------------------------------------------------------------------ */

  /** A client that can't sync anymore (the server changed a model it uses): writes throw `error` until the page reloads. */
  refuseWrites(error: Error) {
    this.writesRefused = error;
  }
  private writesRefused: Error | null = null;

  private assertWritable() {
    if (this.previewing) return;
    if (this.writesRefused) throw this.writesRefused;
    if (this.options.readOnly) throw new ReadOnlyError("This client is read-only (createDatabaseClient({ readOnly: true }))");
    const session = this.verifiedSession;
    if (session?.readOnly) throw new ReadOnlyError(session.viewer === null ? "This client is read-only (anonymous session)" : "This client is read-only (the server's session is read-only)");
  }

  /** Runs `fn` as one transaction: applied immediately, sent atomically, undone as one step. */
  tx<T>(fn: () => T): { result: T; handle: TransactionHandle } {
    this.assertWritable();
    if (this.openHandle) return { result: fn(), handle: this.openHandle };
    const id = this.environment.newId();
    const handle = new Handle(id);
    this.replica.begin(id);
    this.openHandle = handle;
    let result: T;
    try {
      result = this.reactivity.batch(fn);
    } catch (error) {
      this.openHandle = null;
      this.replica.abort();
      this.flushChanges();
      throw error;
    }
    this.openHandle = null;
    let sealed;
    try {
      sealed = this.replica.seal();
    } finally {
      this.flushChanges();
    }
    this.afterSeal(handle, sealed !== null);
    return { result: result!, handle };
  }

  /**
   * Runs `fn` as a preview (`spec/replica.md` §4.3): its writes change rows on this device only, are never sent,
   * stored or undoable, and work on read-only clients. Write handles inside it settle at once. Returns the
   * preview's id for `discardPreview`, or null when `fn` wrote nothing.
   */
  preview(fn: () => void): string | null {
    if (this.openHandle) throw new Error("A preview can't run inside a transaction");
    const id = this.environment.newId();
    const handle = new Handle(id);
    this.replica.begin(id, "preview");
    this.openHandle = handle;
    this.previewing = true;
    let sealed;
    try {
      this.reactivity.batch(fn);
      sealed = this.replica.seal();
    } catch (error) {
      this.replica.abort();
      throw error;
    } finally {
      this.openHandle = null;
      this.previewing = false;
      this.flushChanges();
    }
    handle.settle(null);
    return sealed ? id : null;
  }

  /** Removes a preview: rows only it created disappear, the others show their synced state. */
  discardPreview(id: string) {
    this.replica.discardPreview(id);
    this.flushChanges();
  }

  private afterSeal(handle: Handle, sealed: boolean) {
    this.undoAtom?.changed();
    if (!sealed) {
      handle.settle(null);
      return;
    }
    this.handles.set(handle.id, handle);
    this.scheduleFlush();
    this.emitOutbox();
  }

  /** Applies an op to the open transaction (opening one when needed). */
  private applyOp(op: Operation): { handle: TransactionHandle; unloaded: number } {
    let unloaded = 0;
    const { handle } = this.tx(() => {
      unloaded = this.replica.apply(op).unloaded;
      this.flushChanges();
    });
    return { handle, unloaded };
  }

  writeField(row: RowState, field: number, value: unknown) {
    this.setFields(row, { [row.table.meta.fieldNames[field]!]: value });
  }

  setFields(row: RowState, data: Record<string, unknown>) {
    this.assertWritable();
    if (!row.visible) throw new Error(`Cannot modify deleted ${row.model} ${row.id}`);
    this.replica.setDraft(row.model, row.id, completeUpdate(row.table.meta, data, toRowObject(row.table.meta, row.data), this.environment));
    this.flushChanges();
    if (!this.openHandle && this.options.autoSave === "microtask") this.scheduleAutoSave(row);
  }

  private scheduleAutoSave(row: RowState) {
    if (this.autoSaveRows.size === 0) {
      queueMicrotask(() => {
        const rows = [...this.autoSaveRows];
        this.autoSaveRows.clear();
        for (const r of rows) this.save(r);
      });
    }
    this.autoSaveRows.add(row);
  }

  save(row: RowState): TransactionHandle | null {
    if (!row.draft) return null;
    return this.tx(() => this.replica.includeDraft(row.model, row.id)).handle;
  }

  revert(row: RowState) {
    this.replica.revertDraft(row.model, row.id);
    this.flushChanges();
  }

  update(row: RowState, data: Record<string, unknown>): TransactionHandle {
    return this.tx(() => this.setFields(row, data)).handle;
  }

  create(model: string, input: RowData): object {
    this.assertWritable();
    const meta = this.schema.meta[model];
    if (!meta) throw new Error(`Unknown model "${model}"`);
    const data = completeRow(meta, input, this.environment);
    this.applyOp({ type: "create", model, id: data.id as string, data });
    return this.entityFor(this.replica.table(model).rows.get(data.id as string)!);
  }

  archive(row: RowState): TransactionHandle {
    return this.applyOp({ type: "archive", model: row.model, id: row.id, archivedAt: this.environment.now(), archivedBy: this.viewerId }).handle;
  }

  unarchive(row: RowState): TransactionHandle {
    return this.applyOp({ type: "unarchive", model: row.model, id: row.id }).handle;
  }

  delete(row: RowState): DeleteResult {
    this.assertWritable();
    if (!row.visible) throw new Error(`${row.model} ${row.id} is already deleted`);
    const { handle, unloaded } = this.applyOp({ type: "delete", model: row.model, id: row.id });
    return { handle, undoable: unloaded === 0, unloadedDescendants: unloaded };
  }

  async loadSubtree(row: RowState): Promise<void> {
    for (const child of row.table.meta.cascadingChildren) {
      await this.loadCoverage(child.source, child.fk, row.id);
      const table = this.replica.table(child.source);
      for (const c of [...table.bucket(table.meta.fieldIndex[child.fk]!, row.id)]) if (c.visible) await this.loadSubtree(c);
    }
  }

  /* --------------------------------------------------------------------------------------------
   * Undo / redo
   * ------------------------------------------------------------------------------------------ */

  private trackUndo() {
    if (this.reactivity.isTracking()) (this.undoAtom ??= this.reactivity.atom("undo")).report();
  }

  get canUndo() {
    this.trackUndo();
    return this.replica.canUndo;
  }

  get canRedo() {
    this.trackUndo();
    return this.replica.canRedo;
  }

  undo(): UndoResult | null {
    return this.invert("undo");
  }

  redo(): UndoResult | null {
    return this.invert("redo");
  }

  private invert(kind: "undo" | "redo"): UndoResult | null {
    this.assertWritable();
    const id = this.environment.newId();
    let result;
    try {
      result = kind === "undo" ? this.replica.undo(id) : this.replica.redo(id);
    } finally {
      this.flushChanges();
    }
    if (!result) return null;
    const handle = new Handle(id);
    this.afterSeal(handle, result.transaction !== null);
    return { handle, skipped: result.skipped };
  }

  undoGroup<T>(fn: () => T): T {
    const opened = this.replica.beginUndoGroup();
    try {
      return fn();
    } finally {
      if (opened) this.replica.endUndoGroup();
      this.undoAtom?.changed();
    }
  }

  /* --------------------------------------------------------------------------------------------
   * Outbox and server input
   * ------------------------------------------------------------------------------------------ */

  private scheduleFlush() {
    if (this.flushScheduled) return;
    this.flushScheduled = true;
    queueMicrotask(() => this.flush());
  }

  /** Sends sealed transactions that weren't sent yet. */
  flush() {
    this.flushScheduled = false;
    const batch = this.replica.outbox().filter((tx) => !this.sent.has(tx.clientTransactionId));
    if (batch.length === 0) return;
    for (const tx of batch) this.markSent(tx.clientTransactionId);
    this.options.transport?.send(batch);
  }

  private markSent(transactionId: string) {
    this.sent.add(transactionId);
    const handle = this.handles.get(transactionId);
    if (handle && handle.status === "pending") {
      handle.status = "sent";
      handle.resolveSent();
    }
  }

  /** Transactions not yet confirmed (resent after a reconnect; the server dedupes). */
  unconfirmed(): WireTransaction[] {
    return this.replica.outbox();
  }

  /**
   * About to send the outbox: transactions not sent before take the current sync id as their base (or the one
   * another tab stored when it sent them, `storedBases`). Returns the ids stamped with the current sync id.
   */
  stampOutbox(storedBases?: ReadonlyMap<string, string>): string[] {
    const stamped = this.replica.stampBases(storedBases);
    if (stamped.length) this.emitOutbox();
    return stamped;
  }

  /** The server refused, unapplied, the request that first sent these: they count as never sent. */
  unstampOutbox(transactionIds: Iterable<string>) {
    this.replica.unstampBases(transactionIds);
    this.emitOutbox();
  }

  /** Marks every pending transaction as sent (transports that send the whole outbox themselves). */
  markAllSent() {
    for (const tx of this.replica.outbox()) this.markSent(tx.clientTransactionId);
  }

  receive(packet: SyncPacket) {
    this.replica.receive(packet);
    this.flushChanges();
  }

  /** Wire rows (`[...fields, stamp]`) from a bootstrap or storage; persisted only while someone persists (storage). */
  ingest(model: string, rows: readonly WireRow[], persist = this.persistListeners.size > 0) {
    this.replica.ingest(model, rows, { persist });
    this.flushChanges();
  }

  /**
   * Replaces what the server sent before with what `bootstrap` delivers (the server can't catch this client up: it
   * was restored from a backup, so its stamps may be lower than the held ones). Rows of the models it delivers that
   * it doesn't deliver again are dropped, what is held of the other models is revalidated, and pending transactions
   * stay.
   */
  async replaceServerState(bootstrap: () => Promise<void>, delivers: (meta: ModelMeta) => boolean): Promise<void> {
    const metas = Object.values(this.schema.meta).filter((meta) => !meta.serverOnly);
    const generations = new Map(metas.filter(delivers).map((meta) => [meta.name, this.replica.startReload(meta.name)]));
    await bootstrap();
    for (const [model, generation] of generations) this.replica.finishReload(model, generation);
    this.replica.requestRevalidation(metas.filter((meta) => !generations.has(meta.name)).map((meta) => meta.name));
    this.flushChanges();
  }

  /** Restores persisted state (rows, tokens, plan, sync id, outbox) and resends the outbox. */
  restore(state: Parameters<Replica["load"]>[0]) {
    this.replica.load(state);
    this.flushChanges();
    for (const tx of this.replica.outbox()) this.handles.set(tx.clientTransactionId, new Handle(tx.clientTransactionId));
    if (state.outbox.length) {
      this.scheduleFlush();
      this.emitOutbox();
    }
  }

  onPersist(listener: (delta: PersistDelta) => void): () => void {
    this.persistListeners.add(listener);
    return () => this.persistListeners.delete(listener);
  }

  onOutboxChange(listener: () => void): () => void {
    this.outboxListeners.add(listener);
    return () => this.outboxListeners.delete(listener);
  }

  private emitOutbox() {
    for (const listener of this.outboxListeners) listener();
  }

  /** Every server-confirmed row (a full storage dump). */
  snapshot(): PersistRow[] {
    return this.replica.snapshot();
  }
}

function sameViewer(a: SessionViewer | undefined, b: SessionViewer | undefined): boolean {
  return a === b || (!!a && !!b && a.model === b.model && a.id === b.id);
}

function sameSession(a: SessionState, b: SessionState): boolean {
  return sameViewer(a.viewer, b.viewer) && a.readOnly === b.readOnly && a.claims.length === b.claims.length && a.claims.every((claim, index) => claim === b.claims[index]);
}

function warnReactivityMismatch(name: string) {
  if (warnedMismatch || (typeof process !== "undefined" && process.env?.NODE_ENV === "production")) return;
  warnedMismatch = true;
  console.warn(
    `clientdb: an effect() or computed() from @clientdb/client read data of a client that uses ${name} reactivity, so it won't re-run when that data changes. ` +
      `Use db.$computed() and db.$effect(), which follow the client's reactivity.`,
  );
}

export { sameSession, sameViewer };
export { EntityBase, Model };
