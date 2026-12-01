import {
  completeRow,
  Replica,
  toRowObject,
  type ChangeSet,
  type Env,
  type Op,
  type PersistDelta,
  type PersistRow,
  type RowData,
  type RowState,
  type SyncPacket,
  type TxRejection,
  type WireRow,
  type WireTx,
} from "@clientdb/core";
import { generateId, type AnySchema, type ModelNames } from "@clientdb/schema";
import { EntityBase, instantiate, Model, type EntityHost } from "./entity";
import { Query, specKey, type QueryHost, type QuerySpec } from "./query";
import { signals, type ReactiveAtom, type Reactivity } from "./reactivity";
import type { Transport } from "./protocol";
import type { Collection, CollectionStatus, DeleteResult, ModelAccessors, ModelsOption, TxHandle, UndoResult } from "./types";

export interface ClientOptions<S extends AnySchema, M extends ModelsOption<S>> {
  readonly schema: S;
  readonly models?: M;
  readonly reactivity?: Reactivity;
  readonly transport?: Transport;
  /** Member id of the viewer; recorded as `archivedBy`. `null` for anonymous read-only sessions. */
  readonly viewerId?: string | null;
  readonly clientId?: string;
  readonly readOnly?: boolean;
  readonly autoSave?: false | "microtask";
  readonly undoLimit?: number;
  readonly onTxError?: (rejection: TxRejection) => void;
  /** Fetches rows for partial models (`model`, index field, key). Wired to `/partial` by the sync client. */
  readonly loader?: (model: string, field: string | null, key: unknown) => Promise<void>;
  /** Clock and id source (tests). */
  readonly env?: Env;
}

const RESERVED = new Set(["tx", "undo", "redo", "undoGroup", "canUndo", "canRedo", "receive", "ingest", "schema", "reactivity", "viewerId", "pendingCount", "call", "markCovered", "clientId", "groups", "flush", "lastSyncId", "view", "replica"]);

const defaultEnv: Env = { now: () => Date.now(), newId: () => generateId() };

class Handle implements TxHandle {
  status: TxHandle["status"] = "pending";
  rejection: TxRejection | null = null;
  readonly sent: Promise<void>;
  readonly confirmed: Promise<void>;
  resolveSent!: () => void;
  resolveConfirmed!: () => void;
  rejectConfirmed!: (error: Error) => void;

  constructor(readonly id: string) {
    this.sent = new Promise((resolve) => (this.resolveSent = resolve));
    this.confirmed = new Promise((resolve, reject) => {
      this.resolveConfirmed = resolve;
      this.rejectConfirmed = reject;
    });
    this.confirmed.catch(() => {});
  }

  settle(rejection: TxRejection | null) {
    this.resolveSent();
    if (rejection) {
      this.status = "rejected";
      this.rejection = rejection;
      this.rejectConfirmed(new TxError(rejection));
    } else {
      this.status = "confirmed";
      this.resolveConfirmed();
    }
  }
}

export class TxError extends Error {
  constructor(readonly rejection: TxRejection) {
    super(`${rejection.code}: ${rejection.message}`);
  }
}

/** Per-row view state, kept in `RowState.slot`. */
interface Slot {
  entity?: object;
  /** Field atoms, then `archived`, then `dirty`. */
  atoms?: (ReactiveAtom | undefined)[];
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
export class ClientView implements EntityHost, QueryHost {
  readonly replica: Replica;
  readonly reactivity: Reactivity;
  readonly viewerId: string | null;
  private readonly env: Env;
  private readonly classes: Record<string, new () => object> = {};
  private readonly membership = new Map<string, ReactiveAtom>();
  private readonly queries = new Map<string, ModelQueries>();
  private readonly interned = new Map<string, Query<object>>();
  private sweepScheduled = false;
  private readonly coverageAtoms = new Map<string, ReactiveAtom>();
  private readonly loading = new Map<string, Promise<void>>();
  private readonly handles = new Map<string, Handle>();
  private readonly sent = new Set<string>();
  private flushScheduled = false;
  private readonly autoSaveRows = new Set<RowState>();
  private openHandle: Handle | null = null;
  private readonly persistListeners = new Set<(delta: PersistDelta) => void>();
  private readonly outboxListeners = new Set<() => void>();
  private undoAtom: ReactiveAtom | undefined;

  constructor(
    readonly schema: AnySchema,
    private readonly options: ClientOptions<AnySchema, ModelsOption<AnySchema>>,
  ) {
    this.reactivity = options.reactivity ?? signals;
    this.viewerId = options.viewerId ?? null;
    this.env = options.env ?? defaultEnv;
    this.replica = new Replica(schema, { clientId: options.clientId ?? generateId(), ...(options.undoLimit ? { undoLimit: options.undoLimit } : {}) });
    for (const meta of Object.values(schema.meta)) {
      if (RESERVED.has(meta.name)) throw new Error(`Model name "${meta.name}" is reserved by the client API`);
      const base = Model(schema, meta.name);
      const custom = (options.models as Record<string, new () => object> | undefined)?.[meta.name];
      if (custom && !(custom.prototype instanceof base)) throw new Error(`Custom class for "${meta.name}" must extend Model(schema, "${meta.name}")`);
      this.classes[meta.name] = custom ?? base;
    }
  }

  get clientId() {
    return this.replica.clientId;
  }

  /* --------------------------------------------------------------------------------------------
   * Change sets → atoms, queries, handles, listeners
   * ------------------------------------------------------------------------------------------ */

  /** Applies whatever the replica changed since the last call. */
  flushChanges() {
    const changes = this.replica.take();
    if (
      changes.rows.length === 0 &&
      changes.resets.length === 0 &&
      changes.settled.length === 0 &&
      changes.drafts.length === 0 &&
      changes.coverage.length === 0 &&
      changes.reload.length === 0 &&
      !changes.persist
    )
      return;
    this.reactivity.batch(() => this.apply(changes));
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
    for (const { txId, rejection } of changes.settled) {
      const handle = this.handles.get(txId);
      this.handles.delete(txId);
      this.sent.delete(txId);
      handle?.settle(rejection);
      if (rejection) this.options.onTxError?.(rejection);
    }
    if (changes.settled.length) this.undoAtom?.changed();
    for (const model of changes.reload) void this.reloadModel(model);
    if (changes.persist) for (const listener of this.persistListeners) listener(changes.persist);
    if (changes.settled.length) this.emitOutbox();
  }

  private atomFor(row: RowState, index: number, label: string): ReactiveAtom {
    const slot = (row.slot ??= {}) as Slot;
    const atoms = (slot.atoms ??= []);
    return (atoms[index] ??= this.reactivity.atom(`${row.model}#${row.id}.${label}`));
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
    return row.data[field];
  }

  getEntity(model: string, id: string): object | undefined {
    const table = this.replica.tables[model];
    if (!table) throw new Error(`Unknown model "${model}"`);
    const row = table.rows.get(id);
    if (!row?.visible) {
      this.reportMembership(model);
      return undefined;
    }
    return this.entityFor(row);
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
    return this.replica.draftFields(row);
  }

  toJSON(row: RowState): RowData {
    return toRowObject(row.table.meta, row.data);
  }

  inverseCollection(model: string, relation: string, id: string): Collection<object> {
    const inverse = this.schema.meta[model]!.inverse[relation]!;
    const source = this.replica.table(inverse.source);
    return this.query({ model: inverse.source, bucket: { field: source.meta.fieldIndex[inverse.fk]!, key: id }, eq: [], in: [], range: [], sort: [], limit: null, archived: "exclude" });
  }

  /* --------------------------------------------------------------------------------------------
   * Queries
   * ------------------------------------------------------------------------------------------ */

  allQuery(model: string, archived: QuerySpec["archived"] = "exclude"): Query<object> {
    return this.query({ model, bucket: null, eq: [], in: [], range: [], sort: [], limit: null, archived });
  }

  /** Interned by spec while observed (or until the end of the current task), then released. */
  query(spec: QuerySpec): Query<object> {
    const key = specKey(spec);
    let q = this.interned.get(key);
    if (!q) {
      q = new Query(this, this.replica.table(spec.model), spec, key);
      this.interned.set(key, q);
      this.scheduleSweep();
    }
    return q;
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
  }

  coverageStatus(model: string, field: string | null, key: unknown): CollectionStatus {
    const meta = this.schema.meta[model]!;
    if (!this.replica.isPartialSource(meta, field)) return "complete";
    const k = coverageKeyOf(model, field, key);
    if (this.reactivity.isTracking()) {
      let atom = this.coverageAtoms.get(k);
      if (!atom) this.coverageAtoms.set(k, (atom = this.reactivity.atom(`coverage:${k}`)));
      atom.report();
    }
    if (this.replica.isCovered(model, field, key)) return "complete";
    return this.loading.has(k) ? "loading" : "partial";
  }

  loadCoverage(model: string, field: string | null, key: unknown): Promise<void> {
    if (this.replica.isCovered(model, field, key)) return Promise.resolve();
    const k = coverageKeyOf(model, field, key);
    const existing = this.loading.get(k);
    if (existing) return existing;
    const loader = this.options.loader;
    if (!loader) return Promise.resolve();
    const promise = loader(model, field, key)
      .then(() => {
        this.replica.markCovered(model, field, key);
        this.flushChanges();
      })
      .finally(() => {
        this.loading.delete(k);
        this.coverageAtoms.get(k)?.changed();
      });
    this.loading.set(k, promise);
    this.coverageAtoms.get(k)?.changed();
    return promise;
  }

  markCovered(model: string, field: string | null, key: unknown) {
    this.replica.markCovered(model, field, key);
    this.flushChanges();
  }

  /* --------------------------------------------------------------------------------------------
   * Writes
   * ------------------------------------------------------------------------------------------ */

  private assertWritable() {
    if (this.options.readOnly) throw new Error("This client is read-only (anonymous session)");
  }

  /** Runs `fn` as one transaction: applied immediately, sent atomically, undone as one step. */
  tx<T>(fn: () => T): { result: T; handle: TxHandle } {
    this.assertWritable();
    if (this.openHandle) return { result: fn(), handle: this.openHandle };
    const id = this.env.newId();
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
  private applyOp(op: Op): { handle: TxHandle; unloaded: number } {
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
    this.replica.setDraft(row.model, row.id, data);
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

  save(row: RowState): TxHandle | null {
    if (!row.draft) return null;
    return this.tx(() => this.replica.includeDraft(row.model, row.id)).handle;
  }

  revert(row: RowState) {
    this.replica.revertDraft(row.model, row.id);
    this.flushChanges();
  }

  update(row: RowState, data: Record<string, unknown>): TxHandle {
    return this.tx(() => this.setFields(row, data)).handle;
  }

  create(model: string, input: RowData): object {
    this.assertWritable();
    const meta = this.schema.meta[model];
    if (!meta) throw new Error(`Unknown model "${model}"`);
    const data = completeRow(meta, input, this.env);
    this.applyOp({ op: "create", model, id: data.id as string, data });
    return this.entityFor(this.replica.table(model).rows.get(data.id as string)!);
  }

  archive(row: RowState): TxHandle {
    return this.applyOp({ op: "archive", model: row.model, id: row.id, archivedAt: this.env.now(), archivedBy: this.viewerId }).handle;
  }

  unarchive(row: RowState): TxHandle {
    return this.applyOp({ op: "unarchive", model: row.model, id: row.id }).handle;
  }

  delete(row: RowState): DeleteResult {
    this.assertWritable();
    if (!row.visible) throw new Error(`${row.model} ${row.id} is already deleted`);
    const { handle, unloaded } = this.applyOp({ op: "delete", model: row.model, id: row.id });
    return { handle, undoable: unloaded === 0, unloadedDescendants: unloaded };
  }

  async loadSubtree(row: RowState): Promise<void> {
    for (const child of row.table.meta.ownedChildren) {
      await this.loadCoverage(child.source, child.fk, row.id);
      const table = this.replica.table(child.source);
      for (const c of [...table.bucket(table.meta.fieldIndex[child.fk]!, row.id)]) if (c.visible) await this.loadSubtree(c);
    }
  }

  call(name: string, args: unknown): TxHandle {
    return this.applyOp({ op: "call", name, args }).handle;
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
    const id = this.env.newId();
    let result;
    try {
      result = kind === "undo" ? this.replica.undo(id) : this.replica.redo(id);
    } finally {
      this.flushChanges();
    }
    if (!result) return null;
    const handle = new Handle(id);
    this.afterSeal(handle, result.tx !== null);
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
    const batch = this.replica.outbox().filter((tx) => !this.sent.has(tx.clientTxId));
    if (batch.length === 0) return;
    for (const tx of batch) this.markSent(tx.clientTxId);
    this.options.transport?.send(batch);
  }

  private markSent(txId: string) {
    this.sent.add(txId);
    const handle = this.handles.get(txId);
    if (handle && handle.status === "pending") {
      handle.status = "sent";
      handle.resolveSent();
    }
  }

  /** Transactions not yet confirmed (resent after a reconnect; the server dedupes). */
  unconfirmed(): WireTx[] {
    return this.replica.outbox();
  }

  /** Marks every pending transaction as sent (transports that send the whole outbox themselves). */
  markAllSent() {
    for (const tx of this.replica.outbox()) this.markSent(tx.clientTxId);
  }

  receive(packet: SyncPacket) {
    this.replica.receive(packet);
    this.flushChanges();
  }

  /** Wire rows (`[...fields, rev, groups]`) from a bootstrap or storage; persisted only while someone persists (storage). */
  ingest(model: string, rows: readonly WireRow[], persist = this.persistListeners.size > 0) {
    this.replica.ingest(model, rows, { persist });
    this.flushChanges();
  }

  async reloadModel(model: string): Promise<void> {
    const loader = this.options.loader;
    if (!loader || !this.schema.meta[model]) return;
    const generation = this.replica.startReload(model);
    await loader(model, null, undefined);
    this.replica.finishReload(model, generation);
    this.flushChanges();
  }

  /** Restores persisted state (rows, groups, sync id, outbox) and resends the outbox. */
  restore(state: Parameters<Replica["load"]>[0]) {
    this.replica.load(state);
    this.flushChanges();
    for (const tx of this.replica.outbox()) this.handles.set(tx.clientTxId, new Handle(tx.clientTxId));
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

function coverageKeyOf(model: string, field: string | null, key: unknown) {
  return field === null ? `${model}:*` : `${model}.${field}=${String(key)}`;
}

/* ------------------------------------------------------------------------------------------------
 * Public API
 * ---------------------------------------------------------------------------------------------- */

export interface ClientApi<S extends AnySchema> {
  readonly schema: S;
  readonly reactivity: Reactivity;
  readonly viewerId: string | null;
  readonly clientId: string;
  readonly canUndo: boolean;
  readonly canRedo: boolean;
  readonly pendingCount: number;
  readonly groups: ReadonlySet<string>;
  readonly lastSyncId: string | null;
  tx(fn: () => void): TxHandle;
  undo(): UndoResult | null;
  redo(): UndoResult | null;
  undoGroup<T>(fn: () => T): T;
  call(name: string, args: unknown): TxHandle;
  receive(packet: SyncPacket): void;
  /** Bulk rows as arrays in schema field order, optionally followed by revision and groups. */
  ingest<N extends ModelNames<S>>(model: N, rows: readonly WireRow[]): void;
  markCovered<N extends ModelNames<S>>(model: N, field: string | null, key: unknown): void;
  /** Sends queued transactions now instead of at the end of the current microtask. */
  flush(): void;
  /** @internal The reactive view (used by the sync client, storage and tests). */
  readonly view: ClientView;
}

export type ClientDb<S extends AnySchema, M = {}> = ClientApi<S> & ModelAccessors<S, M>;

export function createClient<S extends AnySchema, const M extends ModelsOption<S> = {}>(options: ClientOptions<S, M>): ClientDb<S, M> {
  const view = new ClientView(options.schema, options as never);
  const api: Record<string, unknown> = {
    schema: options.schema,
    reactivity: view.reactivity,
    viewerId: view.viewerId,
    clientId: view.clientId,
    groups: view.replica.groups,
    view,
    tx: (fn: () => void) => view.tx(fn).handle,
    undo: () => view.undo(),
    redo: () => view.redo(),
    undoGroup: <T>(fn: () => T) => view.undoGroup(fn),
    call: (name: string, args: unknown) => view.call(name, args),
    receive: (packet: SyncPacket) => view.receive(packet),
    ingest: (model: string, rows: readonly WireRow[]) => view.ingest(model, rows),
    markCovered: (model: string, field: string | null, key: unknown) => view.markCovered(model, field, key),
    flush: () => view.flush(),
  };
  Object.defineProperty(api, "canUndo", { get: () => view.canUndo });
  Object.defineProperty(api, "canRedo", { get: () => view.canRedo });
  Object.defineProperty(api, "pendingCount", { get: () => view.replica.pendingCount });
  Object.defineProperty(api, "lastSyncId", { get: () => view.replica.syncId });

  for (const name of Object.keys(options.schema.meta)) {
    const accessor = {
      get: (id: string) => view.getEntity(name, id),
      create: (data: RowData) => view.create(name, data),
    } as Record<string, unknown>;
    // Collection members resolve to the (interned) live query of the whole model.
    for (const key of ["all", "first", "last", "count", "isEmpty", "status"]) Object.defineProperty(accessor, key, { get: () => (view.allQuery(name) as unknown as Record<string, unknown>)[key] });
    for (const key of ["findById", "where", "orderBy", "limit", "includeArchived", "load"]) {
      accessor[key] = (...args: unknown[]) => (view.allQuery(name) as unknown as Record<string, (...a: unknown[]) => unknown>)[key]!(...args);
    }
    accessor[Symbol.iterator as unknown as string] = () => view.allQuery(name)[Symbol.iterator]();
    Object.defineProperty(accessor, "archived", { get: () => view.allQuery(name, "only") });
    api[name] = accessor;
  }
  return api as unknown as ClientDb<S, M>;
}

export { EntityBase, Model };
