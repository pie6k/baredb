import { generateId, resolveDefault, type AnySchema, type ModelMeta, type ModelNames } from "@clientdb/schema";
import { LiveCollection, type CollectionHost } from "./collection";
import { EntityBase, instantiate, Model, type EntityHost } from "./entity";
import type { Op, RowData, SyncPacket, Transport, TxRejection, WireTx } from "./protocol";
import { signals, type Reactivity } from "./reactivity";
import { ModelStore, type LocalOp, type PendingTx, Rec } from "./store";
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
}

const RESERVED = new Set(["tx", "undo", "redo", "undoGroup", "canUndo", "canRedo", "receive", "ingest", "schema", "reactivity", "viewerId", "pending", "call", "markCovered", "clientId", "groups", "flush"]);

/** A server-confirmed row state, emitted for persistence. `row: null` means the row is gone locally. */
export interface ServerChange {
  readonly model: string;
  readonly id: string;
  readonly row: readonly unknown[] | null;
  readonly rev: number;
  readonly groups: readonly string[] | null;
}

/* ------------------------------------------------------------------------------------------------
 * Undo bookkeeping
 * ---------------------------------------------------------------------------------------------- */

type UndoPart =
  | { readonly kind: "update"; readonly model: string; readonly id: string; readonly before: RowData; readonly after: RowData }
  | { readonly kind: "create"; readonly model: string; readonly id: string }
  | {
      readonly kind: "delete";
      readonly rows: readonly { readonly model: string; readonly data: RowData }[];
      readonly nulled: readonly { readonly model: string; readonly id: string; readonly field: string; readonly value: unknown }[];
    }
  | { readonly kind: "archive"; readonly model: string; readonly id: string }
  | { readonly kind: "unarchive"; readonly model: string; readonly id: string; readonly archivedAt: number; readonly archivedBy: string | null };

interface UndoEntry {
  readonly txIds: Set<string>;
  readonly parts: UndoPart[];
}

type UndoMode = "normal" | "undo" | "redo";

/* ------------------------------------------------------------------------------------------------
 * Transaction handles
 * ---------------------------------------------------------------------------------------------- */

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
}

export class TxError extends Error {
  constructor(readonly rejection: TxRejection) {
    super(`${rejection.code}: ${rejection.message}`);
  }
}

interface MutablePendingTx extends PendingTx {
  ops: Op[];
  localOps: LocalOp[];
  byRec: Map<Rec, LocalOp[]>;
  ready: boolean;
  handle: Handle;
  undoParts: UndoPart[];
  mode: UndoMode;
}

/* ------------------------------------------------------------------------------------------------
 * Engine
 * ---------------------------------------------------------------------------------------------- */

export class ClientCore implements EntityHost, CollectionHost {
  readonly reactivity: Reactivity;
  readonly stores: Record<string, ModelStore> = {};
  readonly clientId: string;
  readonly viewerId: string | null;
  readonly groups = new Set<string>();
  /** Last applied sync id (from the server); used to resume after reconnecting. */
  lastSyncId: string | null = null;
  private readonly classes: Record<string, new () => object> = {};
  private readonly pending: MutablePendingTx[] = [];
  private currentTx: MutablePendingTx | null = null;
  private readonly undoStack: UndoEntry[] = [];
  private readonly redoStack: UndoEntry[] = [];
  private undoGroupEntry: UndoEntry | null = null;
  private undoMode: UndoMode = "normal";
  private readonly tombstones = new Map<string, number>();
  private readonly coverage = new Set<string>();
  private readonly loading = new Map<string, Promise<void>>();
  private readonly coverageAtoms = new Map<string, import("./reactivity").ReactiveAtom>();
  private readonly allCollections = new Map<string, LiveCollection<object>>();
  private readonly archivedCollections = new Map<string, LiveCollection<object>>();
  private readonly inverseCollections = new Map<string, LiveCollection<object>>();
  private flushScheduled = false;
  private autoSaveScheduled = new Set<Rec>();
  private readonly dirtyRecs = new Set<Rec>();
  private readonly serverChanged = new Set<Rec>();
  private readonly serverListeners = new Set<(changes: ServerChange[], meta: { lastSyncId: string | null; groups: string[] }) => void>();
  private readonly outboxListeners = new Set<() => void>();

  constructor(
    readonly schema: AnySchema,
    private readonly options: ClientOptions<AnySchema, ModelsOption<AnySchema>>,
  ) {
    this.reactivity = options.reactivity ?? signals;
    this.clientId = options.clientId ?? generateId();
    this.viewerId = options.viewerId ?? null;
    for (const meta of Object.values(schema.meta)) {
      if (RESERVED.has(meta.name)) throw new Error(`Model name "${meta.name}" is reserved by the client API`);
      this.stores[meta.name] = new ModelStore(meta, this.reactivity);
      const base = Model(schema, meta.name);
      const custom = (options.models as Record<string, new () => object> | undefined)?.[meta.name];
      if (custom && !(custom.prototype instanceof base)) {
        throw new Error(`Custom class for "${meta.name}" must extend Model(schema, "${meta.name}")`);
      }
      this.classes[meta.name] = custom ?? base;
    }
  }

  private store(model: string): ModelStore {
    const store = this.stores[model];
    if (!store) throw new Error(`Unknown model "${model}"`);
    return store;
  }

  private assertWritable() {
    if (this.options.readOnly) throw new Error("This client is read-only (anonymous session)");
  }

  /* --------------------------------------------------------------------------------------------
   * Row <-> object conversion
   * ------------------------------------------------------------------------------------------ */

  toArray(meta: ModelMeta, data: RowData, fillDefaults: boolean): unknown[] {
    const out = new Array<unknown>(meta.fieldNames.length);
    if (fillDefaults) {
      const now = Date.now();
      for (const field of meta.updatedAtFields) if (data[field] === undefined) data = { ...data, [field]: now };
    }
    for (let i = 0; i < meta.fieldNames.length; i++) {
      const name = meta.fieldNames[i]!;
      if (name in data && data[name] !== undefined) {
        out[i] = data[name];
        continue;
      }
      const config = meta.fields[name]!;
      if (!fillDefaults) throw new Error(`Missing field "${name}" for ${meta.name}`);
      if (name === "id") out[i] = meta.idFrom ? meta.idFrom.map((f) => String(data[f])).join("|") : generateId();
      else if (config.hasDefault) out[i] = resolveDefault(config);
      else if (config.nullable) out[i] = null;
      else throw new Error(`Missing required field "${name}" when creating ${meta.name}`);
    }
    return out;
  }

  toObject(meta: ModelMeta, data: readonly unknown[]): RowData {
    const out: RowData = {};
    for (let i = 0; i < meta.fieldNames.length; i++) out[meta.fieldNames[i]!] = data[i];
    return out;
  }

  /* --------------------------------------------------------------------------------------------
   * Entity host
   * ------------------------------------------------------------------------------------------ */

  entityFor(rec: Rec): object {
    return (rec.entity ??= instantiate(this.classes[rec.store.name]!, this, rec));
  }

  readField(rec: Rec, field: number): unknown {
    rec.store.reportField(rec, field);
    return rec.data[field];
  }

  getEntity(model: string, id: string): object | undefined {
    const store = this.store(model);
    const rec = store.recs.get(id);
    if (!rec) {
      store.reportMembership();
      return undefined;
    }
    if (!rec.visible) {
      store.reportMembership();
      return undefined;
    }
    return this.entityFor(rec);
  }

  writeField(rec: Rec, field: number, value: unknown) {
    this.setFields(rec, { [rec.store.meta.fieldNames[field]!]: value });
  }

  setFields(rec: Rec, data: Record<string, unknown>) {
    this.assertWritable();
    if (!rec.visible) throw new Error(`Cannot modify deleted ${rec.store.name} ${rec.id}`);
    const meta = rec.store.meta;
    const draft = (rec.draft ??= new Map());
    for (const [name, value] of Object.entries(data)) {
      const field = meta.fieldIndex[name];
      if (field === undefined) throw new Error(`Unknown field "${name}" on ${meta.name}`);
      if (field === 0) throw new Error(`Cannot change the id of ${meta.name}`);
      draft.set(field, value);
    }
    if (this.currentTx) this.currentTx.recs.add(rec);
    this.reactivity.batch(() => this.recompute(rec));
    if (!this.currentTx && this.options.autoSave === "microtask") this.scheduleAutoSave(rec);
  }

  private scheduleAutoSave(rec: Rec) {
    if (this.autoSaveScheduled.size === 0) {
      queueMicrotask(() => {
        const recs = [...this.autoSaveScheduled];
        this.autoSaveScheduled.clear();
        for (const r of recs) this.save(r);
      });
    }
    this.autoSaveScheduled.add(rec);
  }

  isDirty(rec: Rec): boolean {
    this.dirtyAtom(rec).report();
    return rec.draft !== undefined;
  }

  dirtyFields(rec: Rec): string[] {
    this.dirtyAtom(rec).report();
    return rec.draft ? [...rec.draft.keys()].map((i) => rec.store.meta.fieldNames[i]!) : [];
  }

  private readonly dirtyAtoms = new WeakMap<Rec, import("./reactivity").ReactiveAtom>();
  private dirtyAtom(rec: Rec) {
    let atom = this.dirtyAtoms.get(rec);
    if (!atom) this.dirtyAtoms.set(rec, (atom = this.reactivity.atom(`${rec.store.name}#${rec.id}.isDirty`)));
    return atom;
  }

  isArchived(rec: Rec): boolean {
    return this.isEffectivelyArchived(rec, true);
  }

  isDeleted(rec: Rec): boolean {
    rec.store.reportMembership();
    return !rec.visible;
  }

  toJSON(rec: Rec): RowData {
    return this.toObject(rec.store.meta, rec.data);
  }

  isEffectivelyArchived(rec: Rec, report: boolean): boolean {
    let current: Rec | undefined = rec;
    for (let depth = 0; current && depth < 32; depth++) {
      const store: ModelStore = current.store;
      if (store.archivedAtIndex >= 0) {
        if (report) store.reportColumn(store.archivedAtIndex);
        if (current.data[store.archivedAtIndex] != null) return true;
      }
      const owner = store.meta.owner;
      if (!owner) return false;
      const fk = store.meta.fieldIndex[owner.fk]!;
      if (report) store.reportColumn(fk);
      const parentStore = this.stores[owner.target]!;
      if (report) parentStore.reportMembership();
      current = parentStore.recs.get(current.data[fk] as string);
    }
    return false;
  }

  /* --------------------------------------------------------------------------------------------
   * Collections and coverage
   * ------------------------------------------------------------------------------------------ */

  allCollection(model: string): LiveCollection<object> {
    let collection = this.allCollections.get(model);
    if (!collection) {
      collection = new LiveCollection(this, this.store(model), { source: { kind: "all" }, filters: [], sort: null, limit: null, archived: "exclude" });
      this.allCollections.set(model, collection);
    }
    return collection;
  }

  archivedCollection(model: string): LiveCollection<object> {
    let collection = this.archivedCollections.get(model);
    if (!collection) {
      collection = new LiveCollection(this, this.store(model), { source: { kind: "all" }, filters: [], sort: null, limit: null, archived: "only" });
      this.archivedCollections.set(model, collection);
    }
    return collection;
  }

  inverseCollection(model: string, relation: string, id: string): Collection<object> {
    const key = `${model}.${relation}.${id}`;
    let collection = this.inverseCollections.get(key);
    if (!collection) {
      const inverse = this.store(model).meta.inverse[relation]!;
      const source = this.store(inverse.source);
      const field = source.meta.fieldIndex[inverse.fk]!;
      collection = new LiveCollection(this, source, { source: { kind: "bucket", field, key: id }, filters: [], sort: null, limit: null, archived: "exclude" });
      this.inverseCollections.set(key, collection);
    }
    return collection;
  }

  private coverageKey(store: ModelStore, field: number | null, key: unknown) {
    return field === null ? `${store.name}:*` : `${store.name}.${store.meta.fieldNames[field]}=${String(key)}`;
  }

  private isPartialSource(store: ModelStore, field: number | null): boolean {
    const load = store.meta.load;
    if (typeof load === "object") return field !== null && load.partial.includes(store.meta.fieldNames[field]!);
    return load === "lazy" || load === "onDemand";
  }

  coverageStatus(store: ModelStore, field: number | null, key: unknown): CollectionStatus {
    if (!this.isPartialSource(store, field)) return "complete";
    const coverageKey = this.coverageKey(store, field, key);
    this.coverageAtom(coverageKey).report();
    if (this.coverage.has(coverageKey)) return "complete";
    return this.loading.has(coverageKey) ? "loading" : "partial";
  }

  private coverageAtom(key: string) {
    let atom = this.coverageAtoms.get(key);
    if (!atom) this.coverageAtoms.set(key, (atom = this.reactivity.atom(`coverage:${key}`)));
    return atom;
  }

  /** Records that every row of `(model, field = key)` the viewer may see is present locally. */
  markCovered(model: string, field: string | null, key: unknown) {
    const store = this.store(model);
    const coverageKey = this.coverageKey(store, field === null ? null : store.meta.fieldIndex[field]!, key);
    this.coverage.add(coverageKey);
    this.coverageAtoms.get(coverageKey)?.changed();
  }

  dropCoverage(predicate: (key: string) => boolean) {
    for (const key of [...this.coverage]) {
      if (!predicate(key)) continue;
      this.coverage.delete(key);
      this.coverageAtoms.get(key)?.changed();
    }
  }

  isCovered(model: string, field: string, key: unknown): boolean {
    const store = this.store(model);
    return this.coverage.has(this.coverageKey(store, store.meta.fieldIndex[field]!, key));
  }

  loadCoverage(store: ModelStore, field: number | null, key: unknown): Promise<void> {
    if (!this.isPartialSource(store, field)) return Promise.resolve();
    const coverageKey = this.coverageKey(store, field, key);
    if (this.coverage.has(coverageKey)) return Promise.resolve();
    const existing = this.loading.get(coverageKey);
    if (existing) return existing;
    const loader = this.options.loader;
    if (!loader) return Promise.resolve();
    const promise = loader(store.name, field === null ? null : store.meta.fieldNames[field]!, key)
      .then(() => this.markCovered(store.name, field === null ? null : store.meta.fieldNames[field]!, key))
      .finally(() => {
        this.loading.delete(coverageKey);
        this.coverageAtoms.get(coverageKey)?.changed();
      });
    this.loading.set(coverageKey, promise);
    this.coverageAtoms.get(coverageKey)?.changed();
    return promise;
  }

  /* --------------------------------------------------------------------------------------------
   * Visible state = server base + pending transactions (in order) + unsaved draft
   * ------------------------------------------------------------------------------------------ */

  private recompute(rec: Rec) {
    const store = rec.store;
    const hadDraft = rec.draft !== undefined;
    if (!rec.hasOverlay) {
      if (rec.base === null) {
        store.dropRec(rec);
      } else {
        store.setVisible(rec, rec.base, true);
      }
      return;
    }
    let exists = rec.base !== null;
    let data = (rec.base ?? rec.data).slice();
    if (rec.pending) {
      for (const tx of rec.pending) {
        const ops = (tx as MutablePendingTx).byRec.get(rec);
        if (!ops) continue;
        for (const op of ops) {
          if (op.kind === "create") {
            exists = true;
            data = op.data.slice();
          } else if (op.kind === "delete") {
            exists = false;
          } else if (exists) {
            for (const [field, value] of op.fields) data[field] = value;
          }
        }
      }
    }
    if (rec.draft) {
      if (exists) for (const [field, value] of rec.draft) data[field] = value;
      else rec.draft = undefined;
    }
    store.setVisible(rec, data, exists);
    if (hadDraft || rec.draft) this.dirtyAtoms.get(rec)?.changed();
  }

  /* --------------------------------------------------------------------------------------------
   * Transactions
   * ------------------------------------------------------------------------------------------ */

  private newTx(mode: UndoMode): MutablePendingTx {
    const id = generateId();
    return { clientTxId: id, ops: [], localOps: [], byRec: new Map(), recs: new Set(), sent: false, ready: false, handle: new Handle(id), undoParts: [], mode };
  }

  private addLocalOp(tx: MutablePendingTx, op: LocalOp) {
    tx.localOps.push(op);
    let list = tx.byRec.get(op.rec);
    if (!list) {
      tx.byRec.set(op.rec, (list = []));
      tx.recs.add(op.rec);
      if (!op.rec.pending?.includes(tx)) (op.rec.pending ??= []).push(tx);
    }
    list.push(op);
  }

  /** Runs `fn` collecting ops into one transaction that is applied immediately and sent atomically. */
  tx<T>(fn: () => T): { result: T; handle: TxHandle } {
    this.assertWritable();
    if (this.currentTx) return { result: fn(), handle: this.currentTx.handle };
    const tx = this.newTx(this.undoMode);
    this.pending.push(tx);
    this.currentTx = tx;
    let result: T;
    try {
      result = this.reactivity.batch(fn);
    } catch (error) {
      this.currentTx = null;
      this.reactivity.batch(() => this.discardTx(tx, true));
      throw error;
    }
    this.currentTx = null;
    this.reactivity.batch(() => this.finalizeTx(tx));
    return { result: result!, handle: tx.handle };
  }

  private discardTx(tx: MutablePendingTx, revertDrafts: boolean) {
    const index = this.pending.indexOf(tx);
    if (index >= 0) this.pending.splice(index, 1);
    for (const rec of tx.recs) {
      if (rec.pending) {
        rec.pending = rec.pending.filter((p) => p !== tx);
        if (rec.pending.length === 0) rec.pending = undefined;
      }
      if (revertDrafts) rec.draft = undefined;
      this.recompute(rec);
    }
  }

  private finalizeTx(tx: MutablePendingTx) {
    for (const rec of [...tx.recs]) {
      if (rec.draft && rec.visible) this.draftToOps(tx, rec);
    }
    if (tx.ops.length === 0) {
      this.discardTx(tx, false);
      tx.handle.status = "confirmed";
      tx.handle.resolveSent();
      tx.handle.resolveConfirmed();
      return;
    }
    tx.ready = true;
    for (const rec of tx.recs) this.recompute(rec);
    this.recordUndo(tx);
    this.scheduleFlush();
    this.emitOutbox();
  }

  private draftToOps(tx: MutablePendingTx, rec: Rec) {
    const draft = rec.draft!;
    rec.draft = undefined;
    const meta = rec.store.meta;
    // Value before the draft = replay without the draft.
    const beforeData = this.replayWithout(rec);
    const data: RowData = {};
    const before: RowData = {};
    const after: RowData = {};
    const fields = new Map<number, unknown>();
    for (const [field, value] of draft) {
      if (Object.is(beforeData[field], value)) continue;
      const name = meta.fieldNames[field]!;
      data[name] = value;
      before[name] = beforeData[field];
      after[name] = value;
      fields.set(field, value);
    }
    this.dirtyAtoms.get(rec)?.changed();
    if (fields.size === 0) return;
    tx.ops.push({ op: "update", model: meta.name, id: rec.id, data });
    this.addLocalOp(tx, { kind: "set", rec, fields });
    tx.undoParts.push({ kind: "update", model: meta.name, id: rec.id, before, after });
  }

  private replayWithout(rec: Rec): unknown[] {
    const draft = rec.draft;
    rec.draft = undefined;
    let data = (rec.base ?? rec.data).slice();
    if (rec.pending) {
      for (const tx of rec.pending) {
        for (const op of (tx as MutablePendingTx).byRec.get(rec) ?? []) {
          if (op.kind === "create") data = op.data.slice();
          else if (op.kind === "set") for (const [f, v] of op.fields) data[f] = v;
        }
      }
    }
    rec.draft = draft;
    return data;
  }

  /** Commits ops: inside `db.tx` they join the open transaction, otherwise they form their own. */
  private commit(build: (tx: MutablePendingTx) => void): TxHandle {
    this.assertWritable();
    if (this.currentTx) {
      build(this.currentTx);
      for (const rec of this.currentTx.recs) this.recompute(rec);
      return this.currentTx.handle;
    }
    return this.tx(() => build(this.currentTx!)).handle;
  }

  save(rec: Rec): TxHandle | null {
    if (!rec.draft) return null;
    if (this.currentTx) {
      this.currentTx.recs.add(rec);
      return this.currentTx.handle;
    }
    return this.tx(() => {
      this.currentTx!.recs.add(rec);
    }).handle;
  }

  revert(rec: Rec) {
    if (!rec.draft) return;
    rec.draft = undefined;
    this.reactivity.batch(() => {
      this.recompute(rec);
      this.dirtyAtoms.get(rec)?.changed();
    });
  }

  update(rec: Rec, data: Record<string, unknown>): TxHandle {
    return this.tx(() => {
      this.setFields(rec, data);
    }).handle;
  }

  create(model: string, input: RowData): object {
    this.assertWritable();
    const store = this.store(model);
    const data = this.toArray(store.meta, input, true);
    const id = data[0] as string;
    if (store.recs.get(id)?.visible) throw new Error(`${model} ${id} already exists`);
    let rec = store.recs.get(id);
    this.commit((tx) => {
      rec ??= store.createRec(id, data, null, 0, false);
      tx.ops.push({ op: "create", model, id, data: this.toObject(store.meta, data) });
      this.addLocalOp(tx, { kind: "create", rec, data });
      tx.undoParts.push({ kind: "create", model, id });
    });
    return this.entityFor(rec!);
  }

  archive(rec: Rec): TxHandle {
    const store = rec.store;
    if (!store.meta.archivable) throw new Error(`${store.name} is not archivable`);
    const at = Date.now();
    return this.commit((tx) => {
      tx.ops.push({ op: "archive", model: store.name, id: rec.id, archivedAt: at, archivedBy: this.viewerId });
      this.addLocalOp(tx, { kind: "set", rec, fields: new Map<number, unknown>([[store.archivedAtIndex, at], [store.meta.fieldIndex.archivedBy!, this.viewerId]]) });
      tx.undoParts.push({ kind: "archive", model: store.name, id: rec.id });
    });
  }

  unarchive(rec: Rec): TxHandle {
    const store = rec.store;
    if (!store.meta.archivable) throw new Error(`${store.name} is not archivable`);
    const previousAt = rec.data[store.archivedAtIndex] as number;
    const previousBy = rec.data[store.meta.fieldIndex.archivedBy!] as string | null;
    return this.commit((tx) => {
      tx.ops.push({ op: "unarchive", model: store.name, id: rec.id });
      this.addLocalOp(tx, { kind: "set", rec, fields: new Map([[store.archivedAtIndex, null], [store.meta.fieldIndex.archivedBy!, null]]) });
      tx.undoParts.push({ kind: "unarchive", model: store.name, id: rec.id, archivedAt: previousAt, archivedBy: previousBy });
    });
  }

  /** Visible rows referencing `rec` through relation edges into its model. */
  private referencing(rec: Rec): { rel: { model: string; fk: string; owned: boolean; onDelete: string; nullable: boolean }; rec: Rec }[] {
    const out: { rel: { model: string; fk: string; owned: boolean; onDelete: string; nullable: boolean }; rec: Rec }[] = [];
    for (const store of Object.values(this.stores)) {
      for (const relation of Object.values(store.meta.forward)) {
        if (relation.target !== rec.store.name) continue;
        const field = store.meta.fieldIndex[relation.fk]!;
        const bucket = store.ensureIndex(field).buckets.get(rec.id);
        if (!bucket) continue;
        for (const child of bucket) {
          if (child.visible) out.push({ rel: { model: store.name, fk: relation.fk, owned: relation.owned, onDelete: relation.onDelete, nullable: relation.nullable }, rec: child });
        }
      }
    }
    return out;
  }

  delete(rec: Rec): DeleteResult {
    this.assertWritable();
    if (!rec.visible) throw new Error(`${rec.store.name} ${rec.id} is already deleted`);
    const deleted: Rec[] = [];
    const nulled: { rec: Rec; field: number; value: unknown }[] = [];
    let unloadedDescendants = 0;
    const visit = (target: Rec) => {
      deleted.push(target);
      for (const child of target.store.meta.ownedChildren) {
        const childStore = this.store(child.source);
        if (this.isPartialSource(childStore, childStore.meta.fieldIndex[child.fk]!) && !this.isCovered(child.source, child.fk, target.id)) {
          unloadedDescendants++;
        }
      }
      for (const { rel, rec: ref } of this.referencing(target)) {
        if (deleted.includes(ref)) continue;
        if (rel.owned || rel.onDelete === "cascade") visit(ref);
        else if (rel.onDelete === "setNull") nulled.push({ rec: ref, field: ref.store.meta.fieldIndex[rel.fk]!, value: target.id });
        else throw new Error(`Cannot delete ${target.store.name} ${target.id}: referenced by ${rel.model}.${rel.fk} (onDelete: restrict)`);
      }
    };
    visit(rec);

    const handle = this.commit((tx) => {
      tx.ops.push({ op: "delete", model: rec.store.name, id: rec.id });
      for (const target of deleted) {
        target.draft = undefined;
        this.addLocalOp(tx, { kind: "delete", rec: target });
      }
      for (const entry of nulled) this.addLocalOp(tx, { kind: "set", rec: entry.rec, fields: new Map([[entry.field, null]]) });
      if (unloadedDescendants === 0) {
        tx.undoParts.push({
          kind: "delete",
          rows: deleted.map((target) => ({ model: target.store.name, data: this.toObject(target.store.meta, this.replayWithout(target)) })),
          nulled: nulled.map((n) => ({ model: n.rec.store.name, id: n.rec.id, field: n.rec.store.meta.fieldNames[n.field]!, value: n.value })),
        });
      }
    });
    return { handle, undoable: unloadedDescendants === 0, unloadedDescendants };
  }

  /** Loads every partially loaded owned descendant of `rec`, so a hard delete of it can be undone. */
  async loadSubtree(rec: Rec): Promise<void> {
    for (const child of rec.store.meta.ownedChildren) {
      const store = this.store(child.source);
      const field = store.meta.fieldIndex[child.fk]!;
      await this.loadCoverage(store, field, rec.id);
      const bucket = store.ensureIndex(field).buckets.get(rec.id);
      for (const childRec of [...(bucket ?? [])]) if (childRec.visible) await this.loadSubtree(childRec);
    }
  }

  call(name: string, args: unknown): TxHandle {
    return this.commit((tx) => {
      tx.ops.push({ op: "call", name, args });
    });
  }

  /* --------------------------------------------------------------------------------------------
   * Undo / redo
   * ------------------------------------------------------------------------------------------ */

  private recordUndo(tx: MutablePendingTx) {
    if (tx.undoParts.length === 0) return;
    if (tx.mode === "normal" && this.undoGroupEntry) {
      this.undoGroupEntry.txIds.add(tx.clientTxId);
      this.undoGroupEntry.parts.push(...tx.undoParts);
      return;
    }
    const entry: UndoEntry = { txIds: new Set([tx.clientTxId]), parts: [...tx.undoParts] };
    if (tx.mode === "undo") this.redoStack.push(entry);
    else {
      this.undoStack.push(entry);
      if (this.undoStack.length > (this.options.undoLimit ?? 100)) this.undoStack.shift();
      if (tx.mode === "normal") this.redoStack.length = 0;
    }
  }

  undoGroup<T>(fn: () => T): T {
    if (this.undoGroupEntry) return fn();
    const entry: UndoEntry = { txIds: new Set(), parts: [] };
    this.undoGroupEntry = entry;
    try {
      return fn();
    } finally {
      this.undoGroupEntry = null;
      if (entry.parts.length) {
        this.undoStack.push(entry);
        this.redoStack.length = 0;
      }
    }
  }

  get canUndo() {
    return this.undoStack.length > 0;
  }
  get canRedo() {
    return this.redoStack.length > 0;
  }

  undo(): UndoResult | null {
    const entry = this.undoStack.pop();
    return entry ? this.applyInverse(entry, "undo") : null;
  }

  redo(): UndoResult | null {
    const entry = this.redoStack.pop();
    return entry ? this.applyInverse(entry, "redo") : null;
  }

  private applyInverse(entry: UndoEntry, mode: UndoMode): UndoResult {
    const skipped: { model: string; id: string; field: string }[] = [];
    const previousMode = this.undoMode;
    this.undoMode = mode;
    try {
      const { handle } = this.tx(() => {
        for (const part of [...entry.parts].reverse()) this.invertPart(part, skipped);
      });
      return { handle, skipped };
    } finally {
      this.undoMode = previousMode;
    }
  }

  private invertPart(part: UndoPart, skipped: { model: string; id: string; field: string }[]) {
    switch (part.kind) {
      case "update": {
        const rec = this.store(part.model).recs.get(part.id);
        if (!rec?.visible) {
          skipped.push({ model: part.model, id: part.id, field: "*" });
          return;
        }
        const restore: RowData = {};
        for (const [field, value] of Object.entries(part.after)) {
          const current = rec.data[rec.store.meta.fieldIndex[field]!];
          if (Object.is(current, value)) restore[field] = part.before[field];
          else skipped.push({ model: part.model, id: part.id, field });
        }
        if (Object.keys(restore).length) this.setFields(rec, restore);
        return;
      }
      case "create": {
        const rec = this.store(part.model).recs.get(part.id);
        if (rec?.visible) this.delete(rec);
        return;
      }
      case "delete":
        this.restore(part.rows, part.nulled);
        return;
      case "archive": {
        const rec = this.store(part.model).recs.get(part.id);
        if (rec?.visible) this.unarchive(rec);
        else skipped.push({ model: part.model, id: part.id, field: "archivedAt" });
        return;
      }
      case "unarchive": {
        const rec = this.store(part.model).recs.get(part.id);
        if (!rec?.visible) return;
        const store = rec.store;
        this.commit((tx) => {
          tx.ops.push({ op: "archive", model: store.name, id: rec.id, archivedAt: part.archivedAt, archivedBy: part.archivedBy });
          this.addLocalOp(tx, { kind: "set", rec, fields: new Map<number, unknown>([[store.archivedAtIndex, part.archivedAt], [store.meta.fieldIndex.archivedBy!, part.archivedBy]]) });
          tx.undoParts.push({ kind: "archive", model: store.name, id: rec.id });
        });
        return;
      }
    }
  }

  private restore(rows: readonly { model: string; data: RowData }[], nulled: readonly { model: string; id: string; field: string; value: unknown }[]) {
    this.commit((tx) => {
      tx.ops.push({ op: "restore", rows });
      for (const row of rows) {
        const store = this.store(row.model);
        const data = this.toArray(store.meta, row.data, false);
        const id = data[0] as string;
        const rec = store.recs.get(id) ?? store.createRec(id, data, null, 0, false);
        this.addLocalOp(tx, { kind: "create", rec, data });
        tx.undoParts.push({ kind: "create", model: row.model, id });
      }
      for (const entry of nulled) {
        const rec = this.store(entry.model).recs.get(entry.id);
        if (!rec?.visible) continue;
        const field = rec.store.meta.fieldIndex[entry.field]!;
        if (rec.data[field] !== null) continue;
        tx.ops.push({ op: "update", model: entry.model, id: entry.id, data: { [entry.field]: entry.value } });
        this.addLocalOp(tx, { kind: "set", rec, fields: new Map([[field, entry.value]]) });
      }
    });
  }

  private dropUndoFor(txId: string) {
    for (const stack of [this.undoStack, this.redoStack]) {
      for (let i = stack.length - 1; i >= 0; i--) if (stack[i]!.txIds.has(txId)) stack.splice(i, 1);
    }
  }

  /* --------------------------------------------------------------------------------------------
   * Outbox
   * ------------------------------------------------------------------------------------------ */

  private scheduleFlush() {
    if (this.flushScheduled) return;
    this.flushScheduled = true;
    queueMicrotask(() => this.flush());
  }

  flush() {
    this.flushScheduled = false;
    const batch: WireTx[] = [];
    for (const tx of this.pending) {
      if (!tx.ready || tx.sent) continue;
      tx.sent = true;
      tx.handle.status = "sent";
      batch.push({ clientId: this.clientId, clientTxId: tx.clientTxId, ops: tx.ops });
    }
    if (batch.length === 0) return;
    this.options.transport?.send(batch);
    for (const tx of this.pending) if (tx.sent) tx.handle.resolveSent();
  }

  get pendingCount() {
    return this.pending.length;
  }

  /* --------------------------------------------------------------------------------------------
   * Incoming sync
   * ------------------------------------------------------------------------------------------ */

  /** Bulk ingest for bootstrap: rows as arrays in schema field order. */
  ingest(model: string, rows: readonly unknown[][], rev = 1) {
    this.reactivity.batch(() => this.store(model).ingest(rows, rev));
  }

  /** Bulk ingest of wire rows (`[...fields, rev, groups]`) from a streamed bootstrap or local storage. */
  ingestWire(model: string, rows: readonly unknown[][], persist = true) {
    const store = this.stores[model];
    if (!store) return;
    this.reactivity.batch(() => {
      const { touched, applied } = store.ingestWire(rows);
      for (const rec of touched) this.recompute(rec);
      if (persist) for (const rec of applied) this.serverChanged.add(rec);
    });
    this.emitServerChanges();
  }

  /**
   * Re-fetches every visible row of a model (after a server-side bulk change) and drops rows the server
   * no longer returns. Rows stay visible while the reload is in flight.
   */
  async reloadModel(model: string): Promise<void> {
    const store = this.stores[model];
    const loader = this.options.loader;
    if (!store || !loader) return;
    const generation = ++store.generation;
    await loader(model, null, undefined);
    if (store.generation !== generation) return;
    this.reactivity.batch(() => {
      for (const rec of [...store.recs.values()]) {
        if (!rec.base || rec.seen === generation) continue;
        rec.base = null;
        rec.rev = 0;
        this.serverChanged.add(rec);
        this.recompute(rec);
      }
    });
    this.emitServerChanges();
  }

  /** Subscribes to server-confirmed row changes (for persistent storage). */
  onServerChanges(listener: (changes: ServerChange[], meta: { lastSyncId: string | null; groups: string[] }) => void) {
    this.serverListeners.add(listener);
    return () => this.serverListeners.delete(listener);
  }

  /** Every server-confirmed row currently held (for a full storage dump). */
  serverSnapshot(): ServerChange[] {
    const out: ServerChange[] = [];
    for (const store of Object.values(this.stores)) {
      for (const rec of store.recs.values()) if (rec.base) out.push({ model: store.name, id: rec.id, row: rec.base, rev: rec.rev, groups: rec.groups });
    }
    return out;
  }

  /** Subscribes to outbox changes (transactions added, confirmed or rejected). */
  onOutboxChange(listener: () => void) {
    this.outboxListeners.add(listener);
    return () => this.outboxListeners.delete(listener);
  }

  private emitOutbox() {
    for (const listener of this.outboxListeners) listener();
  }

  private emitServerChanges() {
    if (this.serverChanged.size === 0 && this.serverListeners.size === 0) return;
    const changes: ServerChange[] = [];
    for (const rec of this.serverChanged) changes.push({ model: rec.store.name, id: rec.id, row: rec.base, rev: rec.rev, groups: rec.groups });
    this.serverChanged.clear();
    if (this.serverListeners.size === 0) return;
    const meta = { lastSyncId: this.lastSyncId, groups: [...this.groups] };
    for (const listener of this.serverListeners) listener(changes, meta);
  }

  /** Re-applies persisted outbox transactions as pending local changes (after a reload). */
  restoreOutbox(txs: readonly WireTx[]) {
    this.reactivity.batch(() => {
      for (const wire of txs) {
        const tx = this.newTx("normal");
        (tx as { clientTxId: string }).clientTxId = wire.clientTxId;
        (tx.handle as { id: string }).id = wire.clientTxId;
        this.pending.push(tx);
        for (const op of wire.ops) {
          tx.ops.push(op);
          if (op.op === "create" || op.op === "restore") {
            const rows = op.op === "create" ? [{ model: op.model, data: { ...op.data, id: op.id } }] : op.rows;
            for (const row of rows) {
              const store = this.store(row.model);
              const data = this.toArray(store.meta, row.data, true);
              const rec = store.recs.get(data[0] as string) ?? store.createRec(data[0] as string, data, null, 0, false);
              this.addLocalOp(tx, { kind: "create", rec, data });
            }
          } else if (op.op === "update" || op.op === "archive" || op.op === "unarchive") {
            const store = this.store(op.model);
            const rec = store.recs.get(op.id);
            if (!rec) continue;
            const patch: RowData = op.op === "update" ? op.data : op.op === "archive" ? { archivedAt: op.archivedAt, archivedBy: op.archivedBy } : { archivedAt: null, archivedBy: null };
            const fields = new Map<number, unknown>();
            for (const [name, value] of Object.entries(patch)) fields.set(store.meta.fieldIndex[name]!, value);
            this.addLocalOp(tx, { kind: "set", rec, fields });
          } else if (op.op === "delete") {
            const rec = this.store(op.model).recs.get(op.id);
            if (rec) this.addLocalOp(tx, { kind: "delete", rec });
          }
        }
        tx.ready = true;
        for (const rec of tx.recs) this.recompute(rec);
      }
    });
    this.scheduleFlush();
  }

  /** Transactions sent (or queued) but not yet confirmed; resent after a reconnect (the server dedupes). */
  unconfirmed(): WireTx[] {
    return this.pending.filter((tx) => tx.ready).map((tx) => ({ clientId: this.clientId, clientTxId: tx.clientTxId, ops: tx.ops }));
  }

  /** Marks every ready transaction as sent (used by transports that queue while offline). */
  markAllSent() {
    for (const tx of this.pending) {
      if (!tx.ready || tx.sent) continue;
      tx.sent = true;
      tx.handle.status = "sent";
      tx.handle.resolveSent();
    }
  }

  receive(packet: SyncPacket) {
    this.reactivity.batch(() => {
      const touched = this.dirtyRecs;
      touched.clear();
      for (const action of packet.actions) {
        if (action.type === "groups") {
          for (const g of action.add) this.groups.add(g);
          for (const g of action.remove) this.groups.delete(g);
          if (action.remove.length) this.evictUnreachable(touched);
          // New groups can add rows to partially loaded collections; their coverage is no longer complete.
          else if (action.add.length) this.dropCoverage(() => true);
          continue;
        }
        if (action.type === "invalidate") {
          void this.reloadModel(action.model);
          continue;
        }
        const store = this.stores[action.model];
        if (!store) continue;
        const tombstoneKey = `${action.model}:${action.id}`;
        const rec = store.recs.get(action.id);
        if (action.type === "upsert") {
          const tomb = this.tombstones.get(tombstoneKey);
          if (tomb !== undefined && tomb >= action.rev) continue;
          if (!rec) {
            if (!action.full) continue;
            const data = this.toArray(store.meta, action.data, false);
            const created = store.createRec(action.id, data, data, action.rev, true);
            created.groups = action.groups ?? null;
            created.seen = store.generation;
            this.serverChanged.add(created);
            continue;
          }
          rec.seen = store.generation;
          let next: unknown[];
          if (action.full) next = this.toArray(store.meta, action.data, false);
          else {
            if (!rec.base) continue;
            next = rec.base.slice();
            for (const [name, value] of Object.entries(action.data)) {
              const field = store.meta.fieldIndex[name];
              if (field !== undefined) next[field] = value;
            }
          }
          if (store.applyServer(rec, next, action.rev)) {
            if (action.groups) rec.groups = action.groups;
            touched.add(rec);
            this.serverChanged.add(rec);
          } else if (action.rev === rec.rev && action.groups) {
            // Same revision re-delivered through another group (e.g. a newly granted one).
            rec.groups = action.groups;
            this.serverChanged.add(rec);
          }
        } else if (action.moved) {
          if (rec && action.rev > rec.rev) {
            rec.base = null;
            rec.rev = action.rev;
            touched.add(rec);
            this.serverChanged.add(rec);
          }
        } else {
          this.tombstones.set(tombstoneKey, Math.max(action.rev, this.tombstones.get(tombstoneKey) ?? 0));
          if (rec) this.serverDelete(rec, action.rev, touched);
        }
      }
      for (const id of packet.confirmed ?? []) this.settle(id, null, touched);
      for (const rejection of packet.rejected ?? []) this.settle(rejection.clientTxId, rejection, touched);
      for (const rec of touched) this.recompute(rec);
      touched.clear();
      if (packet.syncId !== null) this.lastSyncId = packet.syncId;
    });
    this.emitServerChanges();
    if ((packet.confirmed?.length ?? 0) + (packet.rejected?.length ?? 0) > 0) this.emitOutbox();
  }

  private serverDelete(rec: Rec, rev: number, touched: Set<Rec>) {
    this.serverChanged.add(rec);
    rec.base = null;
    rec.rev = Math.max(rec.rev, rev);
    touched.add(rec);
    for (const child of rec.store.meta.ownedChildren) {
      const store = this.store(child.source);
      const bucket = store.ensureIndex(store.meta.fieldIndex[child.fk]!).buckets.get(rec.id);
      if (!bucket) continue;
      for (const childRec of [...bucket]) {
        this.tombstones.set(`${store.name}:${childRec.id}`, Math.max(rev, childRec.rev));
        this.serverDelete(childRec, rev, touched);
      }
    }
  }

  /** Drops rows whose groups no longer intersect the viewer's groups (demotion, removal). */
  private evictUnreachable(touched: Set<Rec>) {
    for (const store of Object.values(this.stores)) {
      for (const rec of store.recs.values()) {
        if (!rec.groups || rec.base === null) continue;
        if (rec.groups.some((g) => this.groups.has(g))) continue;
        // Eviction is not a server delete: a later re-delivery with the same revision must apply.
        this.serverChanged.add(rec);
        rec.base = null;
        rec.rev = 0;
        touched.add(rec);
        for (const tx of rec.pending ?? []) {
          this.settle(tx.clientTxId, { clientTxId: tx.clientTxId, code: "AccessLost", message: `Lost access to ${store.name} ${rec.id}` }, touched);
        }
      }
    }
    this.dropCoverage(() => true);
  }

  private settle(clientTxId: string, rejection: TxRejection | null, touched: Set<Rec>) {
    const index = this.pending.findIndex((tx) => tx.clientTxId === clientTxId);
    if (index < 0) return;
    const tx = this.pending[index]!;
    this.pending.splice(index, 1);
    for (const rec of tx.recs) {
      if (rec.pending) {
        rec.pending = rec.pending.filter((p) => p !== tx);
        if (rec.pending.length === 0) rec.pending = undefined;
      }
      touched.add(rec);
    }
    const handle = tx.handle;
    if (rejection) {
      handle.status = "rejected";
      handle.rejection = rejection;
      handle.rejectConfirmed(new TxError(rejection));
      this.dropUndoFor(clientTxId);
      this.options.onTxError?.(rejection);
    } else {
      handle.status = "confirmed";
      handle.resolveConfirmed();
    }
  }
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
  ingest<N extends ModelNames<S>>(model: N, rows: readonly unknown[][], rev?: number): void;
  markCovered<N extends ModelNames<S>>(model: N, field: string | null, key: unknown): void;
  /** Sends queued transactions now instead of at the end of the current microtask. */
  flush(): void;
  /** @internal */
  readonly core: ClientCore;
}

export type ClientDb<S extends AnySchema, M = {}> = ClientApi<S> & ModelAccessors<S, M>;

export function createClient<S extends AnySchema, const M extends ModelsOption<S> = {}>(options: ClientOptions<S, M>): ClientDb<S, M> {
  const core = new ClientCore(options.schema, options as never);
  const api: Record<string, unknown> = {
    schema: options.schema,
    reactivity: core.reactivity,
    viewerId: core.viewerId,
    clientId: core.clientId,
    groups: core.groups,
    core,
    tx: (fn: () => void) => core.tx(fn).handle,
    undo: () => core.undo(),
    redo: () => core.redo(),
    undoGroup: <T>(fn: () => T) => core.undoGroup(fn),
    call: (name: string, args: unknown) => core.call(name, args),
    receive: (packet: SyncPacket) => core.receive(packet),
    ingest: (model: string, rows: readonly unknown[][], rev?: number) => core.ingest(model, rows, rev),
    markCovered: (model: string, field: string | null, key: unknown) => core.markCovered(model, field, key),
    flush: () => core.flush(),
  };
  Object.defineProperty(api, "canUndo", { get: () => core.canUndo });
  Object.defineProperty(api, "canRedo", { get: () => core.canRedo });
  Object.defineProperty(api, "pendingCount", { get: () => core.pendingCount });
  Object.defineProperty(api, "lastSyncId", { get: () => core.lastSyncId });

  for (const name of Object.keys(options.schema.meta)) {
    const all = core.allCollection(name);
    const accessor = Object.create(all) as Record<string, unknown>;
    accessor.get = (id: string) => core.getEntity(name, id);
    accessor.create = (data: RowData) => core.create(name, data);
    Object.defineProperty(accessor, "archived", { get: () => core.archivedCollection(name) });
    api[name] = accessor;
  }
  return api as unknown as ClientDb<S, M>;
}

export { EntityBase, Model };
