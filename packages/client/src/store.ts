import type { ModelMeta } from "@clientdb/schema";
import type { ReactiveAtom, Reactivity } from "./reactivity";
import type { Op } from "./protocol";

export interface PendingTx {
  readonly clientTxId: string;
  /** Wire ops sent to the server. */
  readonly ops: readonly Op[];
  /** Ops applied locally: wire ops plus locally expanded cascades and `setNull` effects. */
  readonly localOps: readonly LocalOp[];
  readonly recs: Set<Rec>;
  sent: boolean;
}

export type LocalOp =
  | { readonly kind: "create"; readonly rec: Rec; readonly data: unknown[] }
  | { readonly kind: "set"; readonly rec: Rec; readonly fields: ReadonlyMap<number, unknown> }
  | { readonly kind: "delete"; readonly rec: Rec };

/**
 * One row. `data` is the visible state; `base` is the last server-confirmed state (null when the
 * row is not on the server yet). When nothing local overlays the row, `data === base`.
 */
export class Rec {
  entity: object | undefined = undefined;
  atoms: (ReactiveAtom | undefined)[] | undefined = undefined;
  pending: PendingTx[] | undefined = undefined;
  draft: Map<number, unknown> | undefined = undefined;
  groups: readonly string[] | null = null;
  /** Generation of the last full model reload that saw this row (see `ClientCore.reloadModel`). */
  seen = 0;

  constructor(
    readonly store: ModelStore,
    readonly id: string,
    public data: unknown[],
    public base: unknown[] | null,
    public rev: number,
    public visible: boolean,
  ) {}

  get hasOverlay(): boolean {
    return this.pending !== undefined || this.draft !== undefined;
  }
}

/** Called after a rec's visible state changed: `old` is the previous data, `wasVisible` the previous visibility. */
export type RowListener = (rec: Rec, old: unknown[], wasVisible: boolean) => void;

interface FieldIndex {
  readonly field: number;
  readonly buckets: Map<unknown, Set<Rec>>;
  readonly atoms: Map<unknown, ReactiveAtom>;
}

export class ModelStore {
  readonly recs = new Map<string, Rec>();
  readonly indexes = new Map<number, FieldIndex>();
  private membershipAtom: ReactiveAtom | undefined;
  private readonly columnAtoms: (ReactiveAtom | undefined)[] = [];
  visibleCount = 0;
  generation = 0;
  private readonly anyListeners = new Set<RowListener>();
  private readonly bucketListeners = new Map<number, Map<unknown, Set<RowListener>>>();
  private readonly resetListeners = new Set<() => void>();
  private listenerCount = 0;
  readonly archivedAtIndex: number;

  constructor(
    readonly meta: ModelMeta,
    private readonly reactivity: Reactivity,
  ) {
    for (const index of meta.indexes) {
      const field = meta.fieldIndex[index[0]!]!;
      if (!this.indexes.has(field)) this.indexes.set(field, { field, buckets: new Map(), atoms: new Map() });
    }
    this.archivedAtIndex = meta.archivable ? meta.fieldIndex.archivedAt! : -1;
  }

  get name() {
    return this.meta.name;
  }

  ensureIndex(field: number): FieldIndex {
    let index = this.indexes.get(field);
    if (!index) {
      index = { field, buckets: new Map(), atoms: new Map() };
      for (const rec of this.recs.values()) this.addToBucket(index, rec, rec.data[field]);
      this.indexes.set(field, index);
    }
    return index;
  }

  /* --------------------------------------------------------------------------------------------
   * Row change listeners (incremental collections)
   * ------------------------------------------------------------------------------------------ */

  subscribeAll(listener: RowListener, reset: () => void): () => void {
    this.anyListeners.add(listener);
    this.resetListeners.add(reset);
    this.listenerCount++;
    return () => {
      this.anyListeners.delete(listener);
      this.resetListeners.delete(reset);
      this.listenerCount--;
    };
  }

  /** Listens to recs whose `field` equals `key` before or after a change. */
  subscribeBucket(field: number, key: unknown, listener: RowListener, reset: () => void): () => void {
    let byKey = this.bucketListeners.get(field);
    if (!byKey) this.bucketListeners.set(field, (byKey = new Map()));
    let set = byKey.get(key);
    if (!set) byKey.set(key, (set = new Set()));
    set.add(listener);
    this.resetListeners.add(reset);
    this.listenerCount++;
    return () => {
      set!.delete(listener);
      if (set!.size === 0) byKey!.delete(key);
      this.resetListeners.delete(reset);
      this.listenerCount--;
    };
  }

  private emitRow(rec: Rec, old: unknown[], wasVisible: boolean) {
    if (this.listenerCount === 0) return;
    for (const listener of this.anyListeners) listener(rec, old, wasVisible);
    for (const [field, byKey] of this.bucketListeners) {
      const before = byKey.get(old[field]);
      if (before) for (const listener of before) listener(rec, old, wasVisible);
      if (!Object.is(old[field], rec.data[field])) {
        const after = byKey.get(rec.data[field]);
        if (after) for (const listener of after) listener(rec, old, wasVisible);
      }
    }
  }

  /** Bulk changes (ingest) skip per-row events; listeners recompute instead. */
  private emitReset() {
    if (this.listenerCount === 0) return;
    for (const reset of [...this.resetListeners]) reset();
  }

  /* --------------------------------------------------------------------------------------------
   * Dependency reporting. Atoms are created lazily and only while a derivation is tracking.
   * ------------------------------------------------------------------------------------------ */

  reportMembership() {
    if (!this.reactivity.isTracking()) return;
    (this.membershipAtom ??= this.reactivity.atom(`${this.name}.members`)).report();
  }

  reportColumn(field: number) {
    if (!this.reactivity.isTracking()) return;
    (this.columnAtoms[field] ??= this.reactivity.atom(`${this.name}.${this.meta.fieldNames[field]}[*]`)).report();
  }

  reportField(rec: Rec, field: number) {
    if (!this.reactivity.isTracking()) return;
    const atoms = (rec.atoms ??= []);
    (atoms[field] ??= this.reactivity.atom(`${this.name}#${rec.id}.${this.meta.fieldNames[field]}`)).report();
  }

  reportBucket(index: FieldIndex, key: unknown) {
    if (!this.reactivity.isTracking()) return;
    let atom = index.atoms.get(key);
    if (!atom) {
      atom = this.reactivity.atom(`${this.name}.${this.meta.fieldNames[index.field]}=${String(key)}`, {
        onUnobserved: () => index.atoms.delete(key),
      });
      index.atoms.set(key, atom);
    }
    atom.report();
  }

  /* --------------------------------------------------------------------------------------------
   * Visible-state transitions. All changes to `rec.data` / `rec.visible` go through here so indexes
   * and atoms stay consistent.
   * ------------------------------------------------------------------------------------------ */

  private addToBucket(index: FieldIndex, rec: Rec, key: unknown) {
    let bucket = index.buckets.get(key);
    if (!bucket) index.buckets.set(key, (bucket = new Set()));
    bucket.add(rec);
    index.atoms.get(key)?.changed();
  }

  private removeFromBucket(index: FieldIndex, rec: Rec, key: unknown) {
    const bucket = index.buckets.get(key);
    if (!bucket) return;
    bucket.delete(rec);
    if (bucket.size === 0) index.buckets.delete(key);
    index.atoms.get(key)?.changed();
  }

  /** Bulk insert path for bootstrap: no per-row notifications, one membership change at the end. */
  ingest(rows: readonly unknown[][], rev: number) {
    const indexes = [...this.indexes.values()];
    for (const data of rows) {
      const id = data[0] as string;
      const existing = this.recs.get(id);
      if (existing) {
        this.applyServer(existing, data, rev);
        continue;
      }
      const rec = new Rec(this, id, data, data, rev, true);
      this.recs.set(id, rec);
      this.visibleCount++;
      for (const index of indexes) {
        const key = data[index.field];
        let bucket = index.buckets.get(key);
        if (!bucket) index.buckets.set(key, (bucket = new Set()));
        bucket.add(rec);
        index.atoms.get(key)?.changed();
      }
    }
    this.membershipAtom?.changed();
    this.emitReset();
  }

  /**
   * Bulk path for wire rows: `[...fields, rev, groups]`. Existing rows only update when `rev` is newer.
   * Returns `touched` (existing recs needing a recompute) and `applied` (every rec whose server state was written).
   */
  ingestWire(rows: readonly unknown[][]): { touched: Rec[]; applied: Rec[] } {
    const fields = this.meta.fieldNames.length;
    const indexes = [...this.indexes.values()];
    const touched: Rec[] = [];
    const applied: Rec[] = [];
    let added = false;
    for (const row of rows) {
      const data = row.slice(0, fields);
      const rev = row[fields] as number;
      const groups = (row[fields + 1] as string[] | undefined) ?? null;
      const id = data[0] as string;
      const existing = this.recs.get(id);
      if (existing) {
        existing.seen = this.generation;
        if (this.applyServer(existing, data, rev)) {
          existing.groups = groups;
          touched.push(existing);
          applied.push(existing);
        } else if (rev === existing.rev && groups) existing.groups = groups;
        continue;
      }
      const rec = new Rec(this, id, data, data, rev, true);
      rec.groups = groups;
      rec.seen = this.generation;
      applied.push(rec);
      this.recs.set(id, rec);
      this.visibleCount++;
      added = true;
      for (const index of indexes) {
        const key = data[index.field];
        let bucket = index.buckets.get(key);
        if (!bucket) index.buckets.set(key, (bucket = new Set()));
        bucket.add(rec);
        index.atoms.get(key)?.changed();
      }
    }
    if (added) {
      this.membershipAtom?.changed();
      this.emitReset();
    }
    return { touched, applied };
  }

  /**
   * Replaces the visible state of `rec` and notifies exactly what changed. Index buckets contain every
   * rec in the store (visible or not, keyed by its latest data) so cascades can find hidden children;
   * collections skip invisible recs.
   */
  setVisible(rec: Rec, data: unknown[], visible: boolean) {
    const wasVisible = rec.visible;
    const old = rec.data;
    rec.data = data;
    rec.visible = visible;
    if (old !== data) this.notifyFields(rec, old, data);
    if (wasVisible !== visible) {
      this.visibleCount += visible ? 1 : -1;
      for (const index of this.indexes.values()) index.atoms.get(data[index.field])?.changed();
      this.membershipAtom?.changed();
    }
    if (old !== data || wasVisible !== visible) this.emitRow(rec, old, wasVisible);
  }

  private notifyFields(rec: Rec, old: unknown[], data: unknown[]) {
    const count = this.meta.fieldNames.length;
    for (let i = 0; i < count; i++) {
      if (Object.is(old[i], data[i])) continue;
      const index = this.indexes.get(i);
      if (index) {
        this.removeFromBucket(index, rec, old[i]);
        this.addToBucket(index, rec, data[i]);
      }
      rec.atoms?.[i]?.changed();
      this.columnAtoms[i]?.changed();
    }
  }

  /** Applies confirmed server state; returns false when the action is stale (`rev` not newer). */
  applyServer(rec: Rec, data: unknown[] | null, rev: number): boolean {
    if (rev <= rec.rev) return false;
    rec.rev = rev;
    rec.base = data;
    return true;
  }

  createRec(id: string, data: unknown[], base: unknown[] | null, rev: number, visible: boolean): Rec {
    const rec = new Rec(this, id, data, base, rev, false);
    this.recs.set(id, rec);
    for (const index of this.indexes.values()) this.addToBucket(index, rec, data[index.field]);
    if (visible) this.setVisible(rec, data, true);
    return rec;
  }

  dropRec(rec: Rec) {
    if (rec.visible) this.setVisible(rec, rec.data, false);
    for (const index of this.indexes.values()) this.removeFromBucket(index, rec, rec.data[index.field]);
    this.recs.delete(rec.id);
  }

}
