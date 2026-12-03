import type { AnySchema, ModelMeta } from "@clientdb/schema";
import type { FieldGroups, LoadKey, LoadMode, LoadResult, Operation, RowData, SyncAction, SyncPacket, TransactionRejection, WireRow, WireTransaction } from "./protocol";
import { CoreError, assertNotGenerated, toRowArray, toRowObject, withoutGenerated } from "./rows";
import { earlierPosition, loadInterestKey, wholeModelKey } from "./interest";

/* ------------------------------------------------------------------------------------------------
 * State
 * ---------------------------------------------------------------------------------------------- */

/**
 * One row. `data` is the visible state (server base, then pending transactions in order, then the
 * unsaved draft); `base` is the last server-confirmed state, null when the server has no copy.
 * A row object stays the same while the row is known, so shells can hold on to it.
 */
export class RowState {
  /** Reserved for the shell (entity instance, reactive atoms). The core never reads it. */
  slot: unknown = undefined;
  transactions: LocalTransaction[] | undefined = undefined;
  draft: Map<number, unknown> | undefined = undefined;
  groups: readonly string[] | null = null;
  /** The restricted fields the viewer reads, with their groups (rows of models with restricted fields, from the server). */
  fieldGroups: FieldGroups | null = null;
  /** Effectively archived: its own `archivedAt` is set, or a parent it cascades from (transitively) is archived. */
  archived = false;
  /** Generation of the last model reload that saw this row. */
  seen = 0;
  /** The replica's server clock when the server last sent this row. */
  stamp = 0;

  constructor(
    readonly table: Table,
    readonly id: string,
    public data: unknown[],
    public base: unknown[] | null,
    public revision: number,
    public visible: boolean,
  ) {}

  get model(): string {
    return this.table.meta.name;
  }
}

export class Table {
  readonly rows = new Map<string, RowState>();
  /** field → key → rows. Buckets hold every known row (visible or not) keyed by its latest data. */
  readonly indexes = new Map<number, Map<unknown, Set<RowState>>>();
  readonly archivedAt: number;
  visibleCount = 0;
  generation = 0;
  /** The generation of a reload that replaces the server's rows whatever their revisions (0: none). */
  replacing = 0;

  constructor(readonly meta: ModelMeta) {
    for (const index of meta.indexes) this.ensureIndex(meta.fieldIndex[index[0]!]!);
    this.archivedAt = meta.archivable ? meta.fieldIndex.archivedAt! : -1;
  }

  get name() {
    return this.meta.name;
  }

  ensureIndex(field: number): Map<unknown, Set<RowState>> {
    let index = this.indexes.get(field);
    if (!index) {
      index = new Map();
      for (const row of this.rows.values()) addToBucket(index, row, row.data[field]);
      this.indexes.set(field, index);
    }
    return index;
  }

  bucket(field: number, key: unknown): ReadonlySet<RowState> {
    if (field === 0) {
      const row = typeof key === "string" ? this.rows.get(key) : undefined;
      return row ? new Set([row]) : EMPTY_SET;
    }
    return this.ensureIndex(field).get(key) ?? EMPTY_SET;
  }
}

const EMPTY_SET: ReadonlySet<RowState> = new Set();
const EMPTY_CHANGES: ChangeSet = Object.freeze({ rows: [], resets: [], settled: [], drafts: [], coverage: [], groups: false, reload: [], persist: null });

function addToBucket(index: Map<unknown, Set<RowState>>, row: RowState, key: unknown) {
  let bucket = index.get(key);
  if (!bucket) index.set(key, (bucket = new Set()));
  bucket.add(row);
}

function removeFromBucket(index: Map<unknown, Set<RowState>>, row: RowState, key: unknown) {
  const bucket = index.get(key);
  if (!bucket) return;
  bucket.delete(row);
  if (bucket.size === 0) index.delete(key);
}

type Effect =
  | { readonly kind: "create"; readonly data: unknown[] }
  | { readonly kind: "set"; readonly fields: ReadonlyMap<number, unknown> }
  | { readonly kind: "delete" };

/** An undo step: the inverse op, applied only where the row still looks like the transaction left it. */
export type UndoStep =
  | { readonly kind: "update"; readonly model: string; readonly id: string; readonly before: RowData; readonly after: RowData; readonly silent?: boolean }
  | { readonly kind: "delete"; readonly model: string; readonly id: string }
  | { readonly kind: "restore"; readonly rows: readonly { readonly model: string; readonly data: RowData }[] }
  | { readonly kind: "archive"; readonly model: string; readonly id: string; readonly archivedAt: number; readonly archivedBy: string | null }
  | { readonly kind: "unarchive"; readonly model: string; readonly id: string };

/**
 * `"preview"`: a local-only transaction (`$action`'s optimistic preview). It changes visible rows like any other,
 * but is never in the outbox, never persisted, never undoable and never settled; `discardPreview` removes it.
 */
export type TransactionMode = "normal" | "undo" | "redo" | "replay" | "preview";

export interface LocalTransaction {
  readonly id: string;
  /** The client that created it (another session's id for transactions restored from storage). */
  readonly clientId: string;
  readonly operations: Operation[];
  readonly effects: Map<RowState, Effect[]>;
  /** Inverse steps in application order (undo applies them from the last to the first). */
  readonly undo: UndoStep[];
  readonly draftRows: Set<RowState>;
  readonly mode: TransactionMode;
  undoable: boolean;
  sealed: boolean;
  /** The sync id when it was first sent (`WireTransaction.base`); null until then. */
  base: string | null;
}

export interface UndoEntry {
  readonly transactionIds: Set<string>;
  readonly steps: UndoStep[];
}

/* ------------------------------------------------------------------------------------------------
 * Change sets
 * ---------------------------------------------------------------------------------------------- */

export interface RowChange {
  readonly row: RowState;
  /** State before this change set; the current state is on `row`. */
  readonly prevData: readonly unknown[];
  readonly prevVisible: boolean;
  readonly prevArchived: boolean;
}

export interface PersistRow {
  readonly model: string;
  readonly id: string;
  /** Server-confirmed row, or null when the row is gone. */
  readonly row: readonly unknown[] | null;
  readonly revision: number;
  readonly groups: readonly string[] | null;
  /** Set for rows of models with restricted fields. */
  readonly fieldGroups?: FieldGroups;
}

export interface PersistDelta {
  readonly rows: readonly PersistRow[];
  readonly syncId: string | null;
  readonly groups: readonly string[];
}

export interface Settled {
  readonly transactionId: string;
  readonly rejection: TransactionRejection | null;
}

export interface ChangeSet {
  readonly rows: readonly RowChange[];
  /** Models that received many new rows at once (bulk ingest): rebuild instead of applying per row. */
  readonly resets: readonly string[];
  readonly settled: readonly Settled[];
  /** Rows whose unsaved draft changed. */
  readonly drafts: readonly RowState[];
  readonly coverage: readonly string[];
  /** The viewer's groups changed: what the server answered under the old ones (server queries) may be stale. */
  readonly groups: boolean;
  /** Models the server invalidated: re-fetch them (`startReload` … `finishReload`). */
  readonly reload: readonly string[];
  readonly persist: PersistDelta | null;
}

interface Prev {
  data: unknown[];
  visible: boolean;
  archived: boolean;
}

export interface ReplicaOptions {
  readonly clientId: string;
  readonly undoLimit?: number;
  /**
   * `"lazy"`: every model is treated as lazy (a client without an eager bootstrap). `"all"`: every model is treated
   * as eager (a client that bootstraps every model). Default `"schema"`: each model's own `load`.
   */
  readonly load?: LoadMode;
  /** Record the load keys and rows each load brought, so `evict` can drop loads as units. */
  readonly trackLoads?: boolean;
}

/** One answered load (a batch of load keys, or a server query's pages): what `evict` drops as a unit. */
export interface TrackedLoad {
  readonly id: number;
  /** Coverage keys it completed that no bootstrap or `markCovered` made permanent. */
  readonly keys: ReadonlySet<string>;
  /** Rows its answers delivered. */
  readonly rows: ReadonlySet<RowState>;
  /** Higher is more recent (`touchLoad`, `touchCoverage`, `touchRow`). */
  readonly lastUsed: number;
}

interface LoadRecord extends TrackedLoad {
  readonly keys: Set<string>;
  readonly rows: Set<RowState>;
  lastUsed: number;
}

/* ------------------------------------------------------------------------------------------------
 * Replica
 * ---------------------------------------------------------------------------------------------- */

/**
 * The client-side replica as a pure state machine (`spec/replica.md`). No IO, timers, promises or
 * reactivity: shells feed it local transactions and server packets and apply the returned change sets.
 */
export class Replica {
  readonly tables: Record<string, Table> = {};
  readonly clientId: string;
  readonly groups = new Set<string>();
  syncId: string | null = null;
  private readonly pending: LocalTransaction[] = [];
  private open: LocalTransaction | null = null;
  /** model → id → revision of the server delete. */
  private readonly tombstones = new Map<string, Map<string, number>>();
  /** model → id → revision of a moved delete: older copies of the row may still be on their way. */
  private readonly moves = new Map<string, Map<string, number>>();
  /** Counts server inputs; a load answer drops only rows the server sent before the load was asked. */
  private serverClock = 0;
  /** Coverage key → the load it stands for. */
  private readonly covered = new Map<string, LoadKey>();
  /** Loads requested and not answered yet. */
  private loadsInFlight = 0;
  private readonly trackLoads: boolean;
  /** Coverage keys no eviction removes (bootstraps, `markCovered`). Only kept while tracking loads. */
  private readonly permanent = new Set<string>();
  private readonly loads = new Map<number, LoadRecord>();
  /** Coverage key → tracked loads that completed it. */
  private readonly keyHolders = new Map<string, Set<number>>();
  /** Row → tracked loads that delivered it. */
  private readonly rowHolders = new Map<RowState, Set<number>>();
  private nextLoadId = 1;
  private usage = 0;
  /** Upserts ignored while loads were in flight: a load's answer may cover them (§7). */
  private ignoredUpserts: Extract<SyncAction, { type: "upsert" }>[] = [];
  private readonly loadMode: LoadMode;
  private readonly undoStack: UndoEntry[] = [];
  private readonly redoStack: UndoEntry[] = [];
  private undoGroupEntry: UndoEntry | null = null;
  private readonly undoLimit: number;

  private changed = new Map<RowState, Prev>();
  private resets = new Set<string>();
  private settled: Settled[] = [];
  private drafts = new Set<RowState>();
  private coverageChanged = new Set<string>();
  private groupsChanged = false;
  private reloads: string[] = [];
  private persistRows = new Set<RowState>();
  private persistDeleted: PersistRow[] = [];
  private persistMeta = false;
  /** Bumped whenever the interest (`interest()`) may have changed: rows of lazy models came or went, or coverage did. */
  interestVersion = 0;
  /** The earliest position a load answered at since the interest was last taken (`takeInterestFrom`). */
  private interestFrom: string | null = null;

  constructor(
    readonly schema: AnySchema,
    options: ReplicaOptions,
  ) {
    this.clientId = options.clientId;
    this.undoLimit = options.undoLimit ?? 100;
    this.loadMode = options.load ?? "schema";
    this.trackLoads = options.trackLoads === true;
    for (const meta of Object.values(schema.meta)) this.tables[meta.name] = new Table(meta);
  }

  table(model: string): Table {
    const table = this.tables[model];
    if (!table) throw new CoreError("Validation", `Unknown model "${model}"`);
    return table;
  }

  /** The visible row, if any. */
  get(model: string, id: string): RowState | undefined {
    const row = this.tables[model]?.rows.get(id);
    return row?.visible ? row : undefined;
  }

  /* --------------------------------------------------------------------------------------------
   * Change collection
   * ------------------------------------------------------------------------------------------ */

  private touch(row: RowState) {
    if (!this.changed.has(row)) this.changed.set(row, { data: row.data, visible: row.visible, archived: row.archived });
  }

  private persist(row: RowState) {
    this.persistRows.add(row);
  }

  private tombstone(model: string, id: string): number | undefined {
    return this.tombstones.size ? this.tombstones.get(model)?.get(id) : undefined;
  }

  private setTombstone(model: string, id: string, revision: number) {
    let byId = this.tombstones.get(model);
    if (!byId) this.tombstones.set(model, (byId = new Map()));
    byId.set(id, Math.max(revision, byId.get(id) ?? 0));
  }

  /** Whether a server delete or move of an unknown row supersedes this copy of it. */
  private superseded(model: string, id: string, revision: number): boolean {
    const tomb = this.tombstone(model, id);
    if (tomb !== undefined && tomb >= revision) return true;
    const moved = this.moves.size ? this.moves.get(model)?.get(id) : undefined;
    return moved !== undefined && moved > revision;
  }

  private setMoved(model: string, id: string, revision: number) {
    let byId = this.moves.get(model);
    if (!byId) this.moves.set(model, (byId = new Map()));
    byId.set(id, Math.max(revision, byId.get(id) ?? 0));
  }

  /** Returns everything that changed since the last call. */
  take(): ChangeSet {
    if (
      this.changed.size === 0 &&
      this.resets.size === 0 &&
      this.settled.length === 0 &&
      this.drafts.size === 0 &&
      this.coverageChanged.size === 0 &&
      !this.groupsChanged &&
      this.reloads.length === 0 &&
      this.persistRows.size === 0 &&
      this.persistDeleted.length === 0 &&
      !this.persistMeta
    )
      return EMPTY_CHANGES;
    const rows: RowChange[] = [];
    for (const [row, prev] of this.changed) {
      if (prev.data === row.data && prev.visible === row.visible && prev.archived === row.archived) continue;
      rows.push({ row, prevData: prev.data, prevVisible: prev.visible, prevArchived: prev.archived });
    }
    let persist: PersistDelta | null = null;
    if (this.persistRows.size || this.persistDeleted.length || this.persistMeta) {
      const out: PersistRow[] = [...this.persistDeleted];
      for (const row of this.persistRows) out.push(persistRow(row));
      persist = { rows: out, syncId: this.syncId, groups: [...this.groups] };
    }
    const result: ChangeSet = {
      rows,
      resets: [...this.resets],
      settled: this.settled,
      drafts: [...this.drafts],
      coverage: [...this.coverageChanged],
      groups: this.groupsChanged,
      reload: this.reloads,
      persist,
    };
    this.changed = new Map();
    this.resets = new Set();
    this.settled = [];
    this.drafts = new Set();
    this.coverageChanged = new Set();
    this.groupsChanged = false;
    this.reloads = [];
    this.persistRows = new Set();
    this.persistDeleted = [];
    this.persistMeta = false;
    return result;
  }

  /* --------------------------------------------------------------------------------------------
   * Visible state
   * ------------------------------------------------------------------------------------------ */

  private replay(row: RowState, withDraft: boolean, withPreviews = true): { exists: boolean; data: unknown[] } {
    let exists = row.base !== null;
    let data = (row.base ?? row.data).slice();
    if (row.transactions) {
      for (const tx of row.transactions) {
        if (!withPreviews && tx.mode === "preview") continue;
        for (const effect of tx.effects.get(row) ?? []) {
          if (effect.kind === "create") {
            exists = true;
            data = effect.data.slice();
          } else if (effect.kind === "delete") exists = false;
          else if (exists) for (const [field, value] of effect.fields) data[field] = value;
        }
      }
    }
    if (withDraft && row.draft && exists) for (const [field, value] of row.draft) data[field] = value;
    return { exists, data };
  }

  private recompute(row: RowState) {
    if (!row.transactions && !row.draft) {
      if (row.base === null) this.drop(row);
      else this.setVisible(row, row.base, true);
      return;
    }
    const { exists, data } = this.replay(row, true);
    if (!exists && row.draft && !row.transactions?.some((tx) => tx.mode === "preview")) {
      row.draft = undefined;
      this.drafts.add(row);
    }
    this.setVisible(row, data, exists);
  }

  /** The single place where visible data changes: keeps indexes, counts and archived flags consistent. */
  private setVisible(row: RowState, data: unknown[], visible: boolean) {
    const old = row.data;
    if (old === data && row.visible === visible) return;
    this.touch(row);
    const table = row.table;
    if (old !== data) {
      for (const [field, index] of table.indexes) {
        if (Object.is(old[field], data[field])) continue;
        removeFromBucket(index, row, old[field]);
        addToBucket(index, row, data[field]);
      }
    }
    if (row.visible !== visible) table.visibleCount += visible ? 1 : -1;
    row.data = data;
    row.visible = visible;
    this.updateArchived(row);
  }

  private computeArchived(row: RowState): boolean {
    if (!row.visible) return false;
    const table = row.table;
    if (table.archivedAt >= 0 && row.data[table.archivedAt] != null) return true;
    return table.meta.cascadingParents.some((relation) => {
      const parentId = row.data[table.meta.fieldIndex[relation.fk]!];
      if (parentId == null) return false;
      const parent = this.tables[relation.target]!.rows.get(parentId as string);
      return parent?.visible === true && parent.archived;
    });
  }

  private updateArchived(row: RowState) {
    const next = this.computeArchived(row);
    if (next === row.archived) return;
    this.touch(row);
    row.archived = next;
    for (const child of row.table.meta.cascadingChildren) {
      const childTable = this.tables[child.source]!;
      for (const c of childTable.bucket(childTable.meta.fieldIndex[child.fk]!, row.id)) this.updateArchived(c);
    }
  }

  private drop(row: RowState) {
    if (row.visible) this.setVisible(row, row.data, false);
    else this.touch(row);
    const table = row.table;
    if (this.isLazy(table.meta)) this.interestVersion++;
    for (const [field, index] of table.indexes) removeFromBucket(index, row, row.data[field]);
    table.rows.delete(row.id);
  }

  private newRow(table: Table, id: string, data: unknown[], base: unknown[] | null, revision: number): RowState {
    const row = new RowState(table, id, data, base, revision, false);
    table.rows.set(id, row);
    if (this.isLazy(table.meta)) this.interestVersion++;
    for (const [field, index] of table.indexes) addToBucket(index, row, data[field]);
    return row;
  }

  /* --------------------------------------------------------------------------------------------
   * Drafts (unsaved edits)
   * ------------------------------------------------------------------------------------------ */

  /**
   * Records unsaved field values. Inside an open transaction they are saved when it seals; inside a preview they
   * apply at once as an update, so the row's own unsaved draft stays out of the preview.
   */
  setDraft(model: string, id: string, data: RowData) {
    const row = this.get(model, id);
    if (!row) throw new CoreError("NotFound", `Cannot modify deleted ${model} ${id}`);
    if (this.open?.mode === "preview") {
      this.apply({ type: "update", model, id, data });
      return;
    }
    const meta = row.table.meta;
    const draft = (row.draft ??= new Map());
    for (const [name, value] of Object.entries(data)) {
      const field = meta.fieldIndex[name];
      if (field === undefined) throw new CoreError("Validation", `Unknown field "${name}" on ${meta.name}`);
      if (field === 0) throw new CoreError("Validation", `Cannot change the id of ${meta.name}`);
      assertNotGenerated(meta, name);
      draft.set(field, value);
    }
    this.drafts.add(row);
    this.open?.draftRows.add(row);
    this.recompute(row);
  }

  revertDraft(model: string, id: string) {
    const row = this.tables[model]?.rows.get(id);
    if (!row?.draft) return;
    row.draft = undefined;
    this.drafts.add(row);
    this.recompute(row);
  }

  /** Field names with unsaved values. */
  draftFields(row: RowState): string[] {
    return row.draft ? [...row.draft.keys()].map((i) => row.table.meta.fieldNames[i]!) : [];
  }

  /** Includes a row's draft in the open transaction (saved when it seals). */
  includeDraft(model: string, id: string) {
    const row = this.tables[model]?.rows.get(id);
    if (!this.open) throw new CoreError("Validation", "No open transaction");
    if (row?.draft && this.open.mode !== "preview") this.open.draftRows.add(row);
  }

  /* --------------------------------------------------------------------------------------------
   * Local transactions
   * ------------------------------------------------------------------------------------------ */

  get inTransaction(): boolean {
    return this.open !== null;
  }

  begin(id: string, mode: TransactionMode = "normal", clientId = this.clientId) {
    if (this.open) throw new CoreError("Validation", "A transaction is already open");
    const tx: LocalTransaction = { id, clientId, operations: [], effects: new Map(), undo: [], draftRows: new Set(), mode, undoable: true, sealed: false, base: null };
    this.open = tx;
    this.pending.push(tx);
  }

  private addEffect(tx: LocalTransaction, row: RowState, effect: Effect) {
    let list = tx.effects.get(row);
    if (!list) {
      tx.effects.set(row, (list = []));
      (row.transactions ??= []).push(tx);
    }
    list.push(effect);
  }

  /** Expands and applies one op to the open transaction. Returns the number of unloaded partial descendants of a delete. */
  apply(op: Operation): { unloaded: number } {
    const tx = this.open;
    if (!tx) throw new CoreError("Validation", "No open transaction");
    const touched = new Set<RowState>();
    const result = this.expand(tx, op, touched);
    tx.operations.push(op);
    for (const row of touched) this.recompute(row);
    return result;
  }

  /**
   * `expand` (`spec/replica.md` §4): turns one op into row effects plus its undo steps. The server
   * implements the same rules in SQL and is checked against the same vectors.
   */
  private expand(tx: LocalTransaction, op: Operation, touched: Set<RowState>): { unloaded: number } {
    switch (op.type) {
      case "create": {
        const table = this.table(op.model);
        const data = toRowArray(table.meta, { ...op.data, id: op.id });
        const existing = table.rows.get(op.id);
        if (existing?.visible) throw new CoreError("Conflict", `${op.model} ${op.id} already exists`);
        const row = existing ?? this.newRow(table, op.id, data, null, 0);
        this.addEffect(tx, row, { kind: "create", data });
        touched.add(row);
        tx.undo.push({ kind: "delete", model: op.model, id: op.id });
        return { unloaded: 0 };
      }
      case "restore": {
        for (const entry of op.rows) {
          const table = this.table(entry.model);
          const data = toRowArray(table.meta, entry.data);
          const id = data[0] as string;
          const row = table.rows.get(id) ?? this.newRow(table, id, data, null, 0);
          this.addEffect(tx, row, { kind: "create", data });
          touched.add(row);
          tx.undo.push({ kind: "delete", model: entry.model, id });
        }
        return { unloaded: 0 };
      }
      case "update": {
        const row = this.visibleRow(op.model, op.id);
        const meta = row.table.meta;
        const current = this.replay(row, false).data;
        const fields = new Map<number, unknown>();
        const before: RowData = {};
        const after: RowData = {};
        for (const [name, value] of Object.entries(op.data)) {
          const field = meta.fieldIndex[name];
          if (field === undefined) throw new CoreError("Validation", `Unknown field "${name}" on ${meta.name}`);
          if (field === 0 || meta.idFrom?.includes(name)) throw new CoreError("Validation", `Cannot change key field "${name}" of ${meta.name}`);
          assertNotGenerated(meta, name);
          fields.set(field, value);
          before[name] = current[field];
          after[name] = value;
        }
        this.addEffect(tx, row, { kind: "set", fields });
        touched.add(row);
        tx.undo.push({ kind: "update", model: op.model, id: op.id, before, after });
        return { unloaded: 0 };
      }
      case "archive":
      case "unarchive": {
        const row = this.visibleRow(op.model, op.id);
        const table = row.table;
        if (!table.meta.archivable) throw new CoreError("Validation", `${op.model} is not archivable`);
        const byField = table.meta.fieldIndex.archivedBy!;
        const current = this.replay(row, false).data;
        const fields = new Map<number, unknown>(
          op.type === "archive"
            ? [
                [table.archivedAt, op.archivedAt],
                [byField, op.archivedBy],
              ]
            : [
                [table.archivedAt, null],
                [byField, null],
              ],
        );
        this.addEffect(tx, row, { kind: "set", fields });
        touched.add(row);
        // Undo restores the previous archive state exactly.
        const previous = current[table.archivedAt] as number | null;
        if (previous !== null) tx.undo.push({ kind: "archive", model: op.model, id: op.id, archivedAt: previous, archivedBy: current[byField] as string | null });
        else if (op.type === "archive") tx.undo.push({ kind: "unarchive", model: op.model, id: op.id });
        return { unloaded: 0 };
      }
      case "delete":
        return this.expandDelete(tx, this.visibleRow(op.model, op.id), touched);
    }
  }

  private visibleRow(model: string, id: string): RowState {
    const row = this.get(model, id);
    if (!row) throw new CoreError("NotFound", `${model} ${id} not found`);
    return row;
  }

  private expandDelete(tx: LocalTransaction, root: RowState, touched: Set<RowState>): { unloaded: number } {
    const deleted: RowState[] = [];
    const seen = new Set<RowState>();
    const nulled: { row: RowState; field: number; value: string }[] = [];
    let unloaded = 0;
    const visit = (target: RowState) => {
      deleted.push(target);
      seen.add(target);
      for (const child of target.table.meta.cascadingChildren) {
        const childTable = this.table(child.source);
        if (!this.isCovered(childTable.name, child.fk, target.id)) unloaded++;
      }
      for (const childTable of Object.values(this.tables)) {
        for (const relation of Object.values(childTable.meta.forward)) {
          if (relation.target !== target.table.name) continue;
          const field = childTable.meta.fieldIndex[relation.fk]!;
          for (const ref of childTable.bucket(field, target.id)) {
            if (!ref.visible || seen.has(ref)) continue;
            if (relation.onDelete === "cascade") visit(ref);
            else if (relation.onDelete === "setNull") nulled.push({ row: ref, field, value: target.id });
            else throw new CoreError("Restrict", `Cannot delete ${target.table.name} ${target.id}: referenced by ${childTable.name}.${relation.fk} (onDelete: restrict)`);
          }
        }
      }
    };
    visit(root);
    // A restore is a create: the database fills generated fields in again.
    const snapshots = deleted.map((row) => ({ model: row.model, data: withoutGenerated(row.table.meta, toRowObject(row.table.meta, this.replay(row, false).data)) }));
    for (const row of deleted) {
      if (row.draft && tx.mode !== "preview") {
        row.draft = undefined;
        this.drafts.add(row);
      }
      this.addEffect(tx, row, { kind: "delete" });
      touched.add(row);
    }
    for (const n of nulled) {
      this.addEffect(tx, n.row, { kind: "set", fields: new Map([[n.field, null]]) });
      touched.add(n.row);
    }
    if (unloaded === 0) {
      // Undo runs steps last-first: rows come back before references to them are restored.
      for (const n of nulled) {
        const name = n.row.table.meta.fieldNames[n.field]!;
        tx.undo.push({ kind: "update", model: n.row.model, id: n.row.id, before: { [name]: n.value }, after: { [name]: null }, silent: true });
      }
      tx.undo.push({ kind: "restore", rows: snapshots });
    } else tx.undoable = false;
    return { unloaded };
  }

  /**
   * Seals the open transaction: unsaved drafts of the rows it touched become update operations. Returns null
   * when it has no operations (nothing to send), otherwise the transaction, now in the outbox.
   */
  seal(): LocalTransaction | null {
    const tx = this.open;
    if (!tx) throw new CoreError("Validation", "No open transaction");
    for (const row of tx.draftRows) {
      if (!row.draft || !row.visible) continue;
      const draft = row.draft;
      row.draft = undefined;
      this.drafts.add(row);
      const current = this.replay(row, false).data;
      const data: RowData = {};
      for (const [field, value] of draft) if (!Object.is(current[field], value)) data[row.table.meta.fieldNames[field]!] = value;
      if (Object.keys(data).length) this.apply({ type: "update", model: row.model, id: row.id, data });
      else this.recompute(row);
    }
    this.open = null;
    if (tx.operations.length === 0) {
      this.remove(tx);
      return null;
    }
    tx.sealed = true;
    this.recordUndo(tx);
    return tx;
  }

  /** Discards the open transaction and reverts its effects (and the drafts of rows it touched). */
  abort() {
    const tx = this.open;
    if (!tx) return;
    this.open = null;
    for (const row of tx.draftRows) {
      if (!row.draft) continue;
      row.draft = undefined;
      this.drafts.add(row);
    }
    this.remove(tx);
    for (const row of tx.draftRows) this.recompute(row);
  }

  /** begin + apply each op + seal. */
  commit(id: string, operations: readonly Operation[], mode: TransactionMode = "normal", clientId = this.clientId): LocalTransaction | null {
    this.begin(id, mode, clientId);
    try {
      for (const op of operations) this.apply(op);
    } catch (error) {
      this.abort();
      throw error;
    }
    return this.seal();
  }

  private remove(tx: LocalTransaction) {
    const index = this.pending.indexOf(tx);
    if (index >= 0) this.pending.splice(index, 1);
    for (const row of tx.effects.keys()) {
      if (row.transactions) {
        row.transactions = row.transactions.filter((t) => t !== tx);
        if (row.transactions.length === 0) row.transactions = undefined;
      }
      this.recompute(row);
    }
  }

  /** Sealed transactions for the server: everything sealed except previews. */
  private unsettled(): LocalTransaction[] {
    return this.pending.filter((tx) => tx.sealed && tx.mode !== "preview");
  }

  /** Sealed transactions not yet confirmed or rejected, in commit order. */
  outbox(): WireTransaction[] {
    return this.unsettled().map((tx) => ({ clientId: tx.clientId, clientTransactionId: tx.id, operations: tx.operations, ...(tx.base === null ? {} : { base: tx.base }) }));
  }

  /**
   * About to send the outbox: every transaction not sent before takes the current sync id as its `base`, or the base
   * `storedBases` holds for it (another tab sent it). Returns the ids stamped with the current sync id (none while
   * there is no sync id: nothing is sent before the first bootstrap).
   */
  stampBases(storedBases?: ReadonlyMap<string, string>): string[] {
    if (this.syncId === null) return [];
    const stamped: string[] = [];
    for (const tx of this.unsettled()) {
      if (tx.base !== null) continue;
      const stored = storedBases?.get(tx.id);
      tx.base = stored ?? this.syncId;
      if (stored === undefined) stamped.push(tx.id);
    }
    return stamped;
  }

  /** The server refused, unapplied, the request that first sent these transactions: they count as never sent. */
  unstampBases(transactionIds: Iterable<string>) {
    const ids = new Set(transactionIds);
    for (const tx of this.unsettled()) if (ids.has(tx.id)) tx.base = null;
  }

  get pendingCount(): number {
    return this.unsettled().length;
  }

  isPending(transactionId: string): boolean {
    return this.unsettled().some((tx) => tx.id === transactionId);
  }

  /** Removes a sealed preview and its effects; rows only it created are gone, the others show their server state again. */
  discardPreview(transactionId: string) {
    const tx = this.pending.find((t) => t.id === transactionId && t.mode === "preview");
    if (tx) this.remove(tx);
  }

  /* --------------------------------------------------------------------------------------------
   * Undo / redo
   * ------------------------------------------------------------------------------------------ */

  private recordUndo(tx: LocalTransaction) {
    if (tx.mode === "replay" || tx.mode === "preview" || tx.undo.length === 0 || !tx.undoable) return;
    if (tx.mode === "normal" && this.undoGroupEntry) {
      this.undoGroupEntry.transactionIds.add(tx.id);
      this.undoGroupEntry.steps.push(...tx.undo);
      return;
    }
    const entry: UndoEntry = { transactionIds: new Set([tx.id]), steps: [...tx.undo] };
    if (tx.mode === "undo") this.redoStack.push(entry);
    else {
      this.undoStack.push(entry);
      if (this.undoStack.length > this.undoLimit) this.undoStack.shift();
      if (tx.mode === "normal") this.redoStack.length = 0;
    }
  }

  beginUndoGroup(): boolean {
    if (this.undoGroupEntry) return false;
    this.undoGroupEntry = { transactionIds: new Set(), steps: [] };
    return true;
  }

  endUndoGroup() {
    const entry = this.undoGroupEntry;
    this.undoGroupEntry = null;
    if (entry?.steps.length) {
      this.undoStack.push(entry);
      this.redoStack.length = 0;
    }
  }

  get canUndo() {
    return this.undoStack.length > 0;
  }

  get canRedo() {
    return this.redoStack.length > 0;
  }

  /** Commits the inverse of the last undo entry as transaction `transactionId`. Null when there is nothing to undo. */
  undo(transactionId: string): { transaction: LocalTransaction | null; skipped: { model: string; id: string; field: string }[] } | null {
    const entry = this.undoStack.pop();
    return entry ? this.invert(entry, transactionId, "undo") : null;
  }

  redo(transactionId: string): { transaction: LocalTransaction | null; skipped: { model: string; id: string; field: string }[] } | null {
    const entry = this.redoStack.pop();
    return entry ? this.invert(entry, transactionId, "redo") : null;
  }

  private invert(entry: UndoEntry, transactionId: string, mode: TransactionMode) {
    const skipped: { model: string; id: string; field: string }[] = [];
    const operations: Operation[] = [];
    for (const step of [...entry.steps].reverse()) {
      switch (step.kind) {
        case "update": {
          const row = this.get(step.model, step.id);
          if (!row) {
            if (!step.silent) skipped.push({ model: step.model, id: step.id, field: "*" });
            break;
          }
          // A preview is not a change by someone else: compare with what the row shows without previews.
          const current = row.transactions?.some((tx) => tx.mode === "preview") ? this.replay(row, true, false).data : row.data;
          const data: RowData = {};
          for (const [name, value] of Object.entries(step.after)) {
            if (Object.is(current[row.table.meta.fieldIndex[name]!], value)) data[name] = step.before[name];
            else if (!step.silent) skipped.push({ model: step.model, id: step.id, field: name });
          }
          if (Object.keys(data).length) operations.push({ type: "update", model: step.model, id: step.id, data });
          break;
        }
        case "delete":
          if (this.get(step.model, step.id)) operations.push({ type: "delete", model: step.model, id: step.id });
          break;
        case "restore": {
          const rows = step.rows.filter((r) => !this.get(r.model, r.data.id as string));
          if (rows.length) operations.push({ type: "restore", rows });
          break;
        }
        case "unarchive":
          if (this.get(step.model, step.id)) operations.push({ type: "unarchive", model: step.model, id: step.id });
          else skipped.push({ model: step.model, id: step.id, field: "archivedAt" });
          break;
        case "archive":
          if (this.get(step.model, step.id)) operations.push({ type: "archive", model: step.model, id: step.id, archivedAt: step.archivedAt, archivedBy: step.archivedBy });
          break;
      }
    }
    // Each op is applied against the state left by the previous ones, so a cascade that already removed a row is skipped.
    this.begin(transactionId, mode);
    try {
      for (const op of operations) {
        if (op.type !== "restore" && op.type !== "create" && !this.get(op.model, op.id)) continue;
        this.apply(op);
      }
    } catch (error) {
      this.abort();
      throw error;
    }
    return { transaction: this.seal(), skipped };
  }

  private dropUndoFor(transactionId: string) {
    for (const stack of [this.undoStack, this.redoStack]) {
      for (let i = stack.length - 1; i >= 0; i--) if (stack[i]!.transactionIds.has(transactionId)) stack.splice(i, 1);
    }
  }

  /* --------------------------------------------------------------------------------------------
   * Coverage (lazy models)
   * ------------------------------------------------------------------------------------------ */

  /** Whether rows of the model arrive only through loads: a lazy model, or any model of a lazy replica (never of an `"all"` one). */
  isLazy(meta: ModelMeta): boolean {
    return this.loadMode === "schema" ? meta.load === "lazy" : this.loadMode === "lazy";
  }

  /**
   * What a read of `(model, field = key)` loads: itself when `field` is a load key of a lazy model, else the whole
   * model (`field` null). Null for eager models: their rows are all on the device.
   */
  coverageOf(meta: ModelMeta, field: string | null, key: unknown): LoadKey | null {
    if (!this.isLazy(meta)) return null;
    return field !== null && meta.loadKeys.includes(field) ? { model: meta.name, field, key } : { model: meta.name, field: null, key: null };
  }

  isCovered(model: string, field: string | null, key: unknown): boolean {
    const coverage = this.coverageOf(this.table(model).meta, field, key);
    return coverage === null || this.covered.has(coverageKey(model, null, null)) || this.covered.has(coverageKey(coverage.model, coverage.field, coverage.key));
  }

  /** Records that every row of `(model, field = key)` the viewer may see is present locally; no eviction removes it. */
  markCovered(model: string, field: string | null, key: unknown) {
    this.cover(model, field, key, null);
  }

  private cover(model: string, field: string | null, key: unknown, holder: LoadRecord | null) {
    const coverageId = coverageKey(model, field, key);
    if (!this.covered.has(coverageId)) {
      this.covered.set(coverageId, { model, field, key: field === null ? null : key });
      this.coverageChanged.add(coverageId);
      this.interestVersion++;
    }
    if (!this.trackLoads) return;
    if (!holder) {
      this.permanent.add(coverageId);
      this.keyHolders.delete(coverageId);
      return;
    }
    if (this.permanent.has(coverageId)) return;
    holder.keys.add(coverageId);
    let holders = this.keyHolders.get(coverageId);
    if (!holders) this.keyHolders.set(coverageId, (holders = new Set()));
    holders.add(holder.id);
  }

  /** The loads that are complete for a model (what a reload of a lazy model fetches again). */
  coveredLoads(model: string): LoadKey[] {
    return [...this.covered.values()].filter((load) => load.model === model);
  }

  /** What reloading a lazy model asks for: its coverage, and by id every held row no coverage includes. */
  reloadLoads(model: string): LoadKey[] {
    const loads = this.coveredLoads(model);
    const table = this.table(model);
    for (const row of table.rows.values()) {
      if (row.base !== null && !this.coversRow(table, row.base)) loads.push({ model, field: "id", key: row.id });
    }
    return loads;
  }

  private dropCoverage() {
    if (this.covered.size) this.interestVersion++;
    for (const coverageId of this.covered.keys()) this.coverageChanged.add(coverageId);
    this.covered.clear();
    this.permanent.clear();
    this.keyHolders.clear();
  }

  /* --------------------------------------------------------------------------------------------
   * Interest (`spec/protocol.md`, "Interest")
   * ------------------------------------------------------------------------------------------ */

  /**
   * The rows of lazy models this replica keeps, as interest keys: every held row by id, and every complete load (the
   * model's name for a whole model). `models` are the lazy models the keys describe; a model with a complete load
   * whose value has no interest key (`interestValue`) is left out, so the server sends all of its changes. Null when
   * no model is lazy.
   */
  interest(): { models: string[]; keys: string[] } | null {
    const models: string[] = [];
    const keys: string[] = [];
    const unexpressible = new Set<string>();
    for (const load of this.covered.values()) {
      if (load.field === null) keys.push(wholeModelKey(load.model));
      else {
        const key = loadInterestKey(load.model, load.field, load.key);
        if (key === null) unexpressible.add(load.model);
        else keys.push(key);
      }
    }
    for (const table of Object.values(this.tables)) {
      if (table.meta.serverOnly || !this.isLazy(table.meta) || unexpressible.has(table.name)) continue;
      models.push(table.name);
      for (const id of table.rows.keys()) keys.push(loadInterestKey(table.name, "id", id)!);
    }
    if (!models.length && !unexpressible.size) return null;
    const listed = new Set(models);
    return { models, keys: [...new Set(keys.filter((key) => listed.has(key.split("\u0000", 1)[0]!)))].sort() };
  }

  /**
   * Takes the earliest position a load answered at since the last call: the interest sent next carries it as `from`.
   * Give it back with `restoreInterestFrom` when that interest never reached the server.
   */
  takeInterestFrom(): string | null {
    const from = this.interestFrom;
    this.interestFrom = null;
    return from;
  }

  restoreInterestFrom(from: string | null) {
    this.interestFrom = earlierPosition(this.interestFrom, from);
  }

  /* --------------------------------------------------------------------------------------------
   * Eviction (`trackLoads`)
   * ------------------------------------------------------------------------------------------ */

  /** Rows held in memory, visible or not. */
  get rowCount(): number {
    let count = 0;
    for (const table of Object.values(this.tables)) count += table.rows.size;
    return count;
  }

  /** The tracked load, while it hasn't been evicted. */
  trackedLoad(id: number): TrackedLoad | undefined {
    return this.loads.get(id);
  }

  /** The tracked loads whose eviction could remove the row: they delivered it, or completed a coverage that includes it. */
  *loadsHolding(row: RowState): Generator<number> {
    yield* this.rowHolders.get(row) ?? [];
    for (const coverageId of rowCoverageKeys(row.table, row.data)) yield* this.keyHolders.get(coverageId) ?? [];
  }

  /** Marks a tracked load as just used. */
  touchLoad(id: number) {
    const load = this.loads.get(id);
    if (load) load.lastUsed = ++this.usage;
  }

  /** Marks the tracked loads that completed the coverage a read of `(model, field = key)` needs as just used. */
  touchCoverage(model: string, field: string | null, key: unknown) {
    if (this.loads.size === 0) return;
    const coverage = this.coverageOf(this.table(model).meta, field, key);
    if (!coverage) return;
    const usage = ++this.usage;
    for (const coverageId of new Set([coverageKey(coverage.model, coverage.field, coverage.key), coverageKey(model, null, null)])) {
      for (const id of this.keyHolders.get(coverageId) ?? []) this.loads.get(id)!.lastUsed = usage;
    }
  }

  /** Marks the tracked loads that hold the row (they delivered it, or completed a coverage that includes it) as just used. */
  touchRow(row: RowState) {
    if (this.loads.size === 0) return;
    const usage = ++this.usage;
    for (const id of this.rowHolders.get(row) ?? []) this.loads.get(id)!.lastUsed = usage;
    for (const coverageId of rowCoverageKeys(row.table, row.data)) {
      for (const id of this.keyHolders.get(coverageId) ?? []) this.loads.get(id)!.lastUsed = usage;
    }
  }

  /**
   * Drops least recently used loads, one at a time, until at most `maxRows` rows are held, skipping those `keep`
   * returns true for. A dropped load's coverage goes (unless another load or a bootstrap completed it too), and with
   * it its rows, except rows that a remaining coverage or load still holds, rows of eager models (unless every model
   * is lazy), and rows with pending writes or unsaved drafts. Returns the ids of the dropped loads.
   */
  evict(maxRows: number, keep: (load: TrackedLoad) => boolean): number[] {
    const evicted: number[] = [];
    if (this.rowCount <= maxRows) return evicted;
    for (const load of [...this.loads.values()].sort((a, b) => a.lastUsed - b.lastUsed)) {
      if (keep(load)) continue;
      this.dropLoad(load);
      evicted.push(load.id);
      if (this.rowCount <= maxRows) break;
    }
    return evicted;
  }

  private dropLoad(load: LoadRecord) {
    this.loads.delete(load.id);
    const candidates = new Set<RowState>();
    for (const row of load.rows) {
      const holders = this.rowHolders.get(row);
      holders?.delete(load.id);
      if (!holders?.size) this.rowHolders.delete(row);
      candidates.add(row);
    }
    for (const coverageId of load.keys) {
      const holders = this.keyHolders.get(coverageId);
      holders?.delete(load.id);
      if (holders?.size) continue;
      this.keyHolders.delete(coverageId);
      const coverage = this.covered.get(coverageId);
      if (!coverage || this.permanent.has(coverageId)) continue;
      this.covered.delete(coverageId);
      this.coverageChanged.add(coverageId);
      this.interestVersion++;
      const table = this.tables[coverage.model]!;
      if (coverage.field === null) for (const row of table.rows.values()) candidates.add(row);
      else if (coverage.field === "id") {
        const row = table.rows.get(String(coverage.key));
        if (row) candidates.add(row);
      } else for (const row of table.bucket(table.meta.fieldIndex[coverage.field]!, coverage.key)) candidates.add(row);
    }
    for (const row of candidates) {
      const table = row.table;
      if (table.rows.get(row.id) !== row || this.rowHolders.has(row) || !this.isLazy(table.meta)) continue;
      if (row.transactions || row.draft || this.coversRow(table, row.data)) continue;
      this.drop(row);
      this.persistDeleted.push({ model: table.name, id: row.id, row: null, revision: 0, groups: null });
    }
  }

  private recordLoad(into: number | undefined): LoadRecord {
    const existing = into === undefined ? undefined : this.loads.get(into);
    if (existing) {
      existing.lastUsed = ++this.usage;
      return existing;
    }
    const load: LoadRecord = { id: this.nextLoadId++, keys: new Set(), rows: new Set(), lastUsed: ++this.usage };
    this.loads.set(load.id, load);
    return load;
  }

  private holdRow(load: LoadRecord, row: RowState | undefined) {
    if (!row || load.rows.has(row)) return;
    load.rows.add(row);
    let holders = this.rowHolders.get(row);
    if (!holders) this.rowHolders.set(row, (holders = new Set()));
    holders.add(load.id);
  }

  /** Whether a covered load includes this row (by whole model, or by the value of one of its load keys). */
  private coversRow(table: Table, data: readonly unknown[]): boolean {
    return this.covered.size > 0 && includesRow(this.covered, table, data);
  }

  /**
   * A load was requested; upserts of rows it may cover are kept aside until `finishLoad`. Returns the ticket to
   * finish it with.
   */
  beginLoad(): number {
    this.loadsInFlight++;
    return this.serverClock;
  }

  /**
   * The answer to a load (`result`), or null when it failed. Marks its load keys covered, applies its rows (a
   * load's rows are always kept), then re-applies the upserts ignored meanwhile that the new coverage includes.
   * Held rows of a key it completes that it doesn't hold, and that the server last sent before the load was asked
   * (`ticket`), left that key or the viewer's reach: they are dropped.
   * With `trackLoads`, returns the id of the tracked load it recorded (`into`: add to that one while it exists).
   */
  finishLoad(ticket: number, result: LoadResult | null, options: { into?: number } = {}): number | null {
    let tracked: LoadRecord | null = null;
    if (result) {
      this.serverClock++;
      if (result.syncId !== undefined) this.interestFrom = earlierPosition(this.interestFrom, result.syncId);
      const record = this.trackLoads ? this.recordLoad(options.into) : null;
      for (const load of result.covered) this.cover(load.model, load.field, load.key, record);
      const answered = new Set<RowState>();
      for (const action of result.actions) {
        this.receiveAction(action, false);
        const row = action.type === "upsert" ? this.tables[action.model]?.rows.get(action.id) : undefined;
        if (row) answered.add(row);
        if (record) this.holdRow(record, row);
      }
      for (const load of result.covered) this.dropMissing(load, answered, ticket);
      const ignored = this.ignoredUpserts;
      this.ignoredUpserts = [];
      for (const action of ignored) this.receiveAction(action, true);
      if (record && record.keys.size === 0 && record.rows.size === 0) this.loads.delete(record.id);
      else tracked = record;
    }
    this.loadsInFlight = Math.max(0, this.loadsInFlight - 1);
    if (this.loadsInFlight === 0) this.ignoredUpserts = [];
    return tracked && this.loads.has(tracked.id) ? tracked.id : null;
  }

  private dropMissing(load: LoadKey, answered: ReadonlySet<RowState>, ticket: number) {
    const table = this.tables[load.model];
    if (!table) return;
    const field = load.field === null ? -1 : table.meta.fieldIndex[load.field];
    if (field === undefined) return;
    let candidates: Iterable<RowState>;
    if (field === -1) candidates = [...table.rows.values()];
    else if (field === 0) candidates = [table.rows.get(String(load.key))].filter((row) => row !== undefined);
    else candidates = [...table.bucket(field, load.key), ...[...table.rows.values()].filter((row) => row.transactions)];
    for (const row of candidates) {
      if (row.base === null || row.stamp > ticket || answered.has(row)) continue;
      if (field !== -1 && row.base[field] !== load.key) continue;
      row.base = null;
      row.revision = 0;
      this.persist(row);
      this.recompute(row);
    }
  }

  /* --------------------------------------------------------------------------------------------
   * Server input
   * ------------------------------------------------------------------------------------------ */

  /**
   * Bulk rows from a bootstrap or local storage: `[...fields, revision, groups]`, then `fieldGroups` for models
   * with restricted fields. Existing rows update only when `revision` is newer, or with the same revision when
   * the restricted fields they reveal changed. Takes ownership of the arrays (they become row data, truncated
   * to the fields).
   */
  ingest(model: string, rows: readonly WireRow[], options: { persist?: boolean } = {}) {
    const table = this.tables[model];
    if (!table) return;
    const width = table.meta.fieldNames.length;
    const persist = options.persist !== false;
    this.serverClock++;
    let added = false;
    for (const wire of rows) {
      const data = wire as unknown[];
      const revision = (data[width] as number | undefined) ?? 1;
      const groups = (data[width + 1] as string[] | null | undefined) ?? null;
      const fieldGroups = (data[width + 2] as FieldGroups | null | undefined) ?? null;
      if (data.length > width) data.length = width;
      hideRestricted(table.meta, data, fieldGroups);
      const id = data[0] as string;
      const existing = table.rows.get(id);
      if (existing) {
        if (this.applyServer(existing, data, revision)) {
          existing.groups = groups;
          existing.fieldGroups = fieldGroups;
          if (persist) this.persist(existing);
          this.recompute(existing);
        } else if (revision === existing.revision && groups) {
          existing.groups = groups;
          this.redeliver(existing, data, fieldGroups);
          if (persist) this.persist(existing);
        }
        continue;
      }
      if (this.superseded(model, id, revision)) continue;
      const row = this.newRow(table, id, data, data, revision);
      row.groups = groups;
      row.fieldGroups = fieldGroups;
      this.sighted(row);
      row.visible = true;
      table.visibleCount++;
      added = true;
      if (persist) this.persist(row);
      if (table.archivedAt >= 0 || table.meta.cascadingParents.length > 0) {
        const archived = this.computeArchived(row);
        if (archived) {
          row.archived = false;
          this.updateArchived(row);
        }
      }
      this.archiveChildren(row);
    }
    if (added) this.resets.add(model);
  }

  /** A newly arrived parent may archive children that arrived before it. */
  private archiveChildren(row: RowState) {
    if (!row.archived) return;
    for (const child of row.table.meta.cascadingChildren) {
      const childTable = this.tables[child.source]!;
      for (const c of childTable.bucket(childTable.meta.fieldIndex[child.fk]!, row.id)) this.updateArchived(c);
    }
  }

  /** A row re-delivered with its revision: the restricted fields it reveals may have changed. */
  private redeliver(row: RowState, data: unknown[], fieldGroups: FieldGroups | null) {
    if (!fieldGroups || row.base === null) return;
    const revealed = (groups: FieldGroups | null) => Object.keys(groups ?? {}).sort().join(",");
    const changed = revealed(fieldGroups) !== revealed(row.fieldGroups);
    row.fieldGroups = fieldGroups;
    if (!changed) return;
    row.base = data;
    this.recompute(row);
  }

  /**
   * Marks a row the server sent; returns whether a replacing reload sees it for the first time (its copy wins
   * whatever the revisions).
   */
  private sighted(row: RowState): boolean {
    const table = row.table;
    const replace = table.replacing !== 0 && table.replacing === table.generation && row.seen !== table.generation;
    row.seen = table.generation;
    row.stamp = this.serverClock;
    return replace;
  }

  private applyServer(row: RowState, data: unknown[] | null, revision: number): boolean {
    const replace = this.sighted(row);
    if (!replace && revision <= row.revision) return false;
    row.revision = revision;
    row.base = data;
    return true;
  }

  receive(packet: SyncPacket) {
    this.serverClock++;
    let covered = !packet.covered?.length;
    for (const action of packet.actions) {
      if (!covered && action.type !== "groups") {
        covered = true;
        for (const load of packet.covered!) this.markCovered(load.model, load.field, load.key);
      }
      this.receiveAction(action, true);
    }
    if (!covered) for (const load of packet.covered!) this.markCovered(load.model, load.field, load.key);
    for (const id of packet.confirmed ?? []) this.settle(id, null);
    for (const rejection of packet.rejected ?? []) this.settle(rejection.clientTransactionId, rejection);
    if (packet.syncId !== null && packet.syncId !== this.syncId) {
      this.syncId = packet.syncId;
      this.persistMeta = true;
    }
  }

  /** `filter`: an upsert of a lazy model's row this replica doesn't hold is kept only when a covered load includes it. */
  private receiveAction(action: SyncAction, filter: boolean) {
    if (action.type === "groups") {
      for (const g of action.add) this.groups.add(g);
      for (const g of action.remove) this.groups.delete(g);
      this.persistMeta = true;
      if (action.remove.length) {
        this.evictUnreachable();
        this.hideUnreachableFields();
        this.pruneIgnoredUpserts();
      }
      // New groups can add rows to lazily loaded collections, so their coverage is no longer complete.
      if (action.add.length || action.remove.length) {
        this.dropCoverage();
        this.groupsChanged = true;
      }
      return;
    }
    if (action.type === "invalidate") {
      this.reloads.push(action.model);
      return;
    }
    const table = this.tables[action.model];
    if (!table) return;
    const row = table.rows.get(action.id);
    if (action.type === "upsert") {
      const tomb = this.tombstone(action.model, action.id);
      if (tomb !== undefined && tomb >= action.revision) return;
      const data = action.row as unknown[];
      const fieldGroups = action.fieldGroups ?? null;
      hideRestricted(table.meta, data, fieldGroups);
      if (!row) {
        if (this.superseded(action.model, action.id, action.revision)) return;
        if (filter && this.isLazy(table.meta) && !this.coversRow(table, data)) {
          if (this.loadsInFlight > 0) this.ignoredUpserts.push(action);
          return;
        }
        const created = this.newRow(table, action.id, data, data, action.revision);
        created.groups = action.groups ?? null;
        created.fieldGroups = fieldGroups;
        this.sighted(created);
        this.persist(created);
        this.setVisible(created, data, true);
        this.archiveChildren(created);
        return;
      }
      if (this.applyServer(row, data, action.revision)) {
        if (action.groups) row.groups = action.groups;
        row.fieldGroups = fieldGroups;
        this.persist(row);
        this.recompute(row);
      } else if (action.revision === row.revision && action.groups) {
        // Same revision re-delivered through another group (e.g. a newly granted one).
        row.groups = action.groups;
        this.redeliver(row, data, fieldGroups);
        this.persist(row);
      }
      return;
    }
    if (action.moved) {
      this.setMoved(action.model, action.id, action.revision);
      if (row && action.revision > row.revision) {
        row.base = null;
        row.revision = action.revision;
        this.persist(row);
        this.recompute(row);
      }
      return;
    }
    this.setTombstone(action.model, action.id, action.revision);
    if (row) this.serverDelete(row, action.revision);
    else this.persistDeleted.push({ model: action.model, id: action.id, row: null, revision: action.revision, groups: null });
  }

  private serverDelete(row: RowState, revision: number) {
    row.base = null;
    row.revision = Math.max(row.revision, revision);
    this.persist(row);
    for (const child of row.table.meta.cascadingChildren) {
      const childTable = this.tables[child.source]!;
      for (const c of [...childTable.bucket(childTable.meta.fieldIndex[child.fk]!, row.id)]) {
        this.setTombstone(child.source, c.id, Math.max(revision, c.revision));
        this.serverDelete(c, revision);
      }
    }
    this.recompute(row);
  }

  /** Drops rows whose groups no longer intersect the viewer's (demotion, removal) and rejects their pending writes. */
  private evictUnreachable() {
    for (const table of Object.values(this.tables)) {
      for (const row of [...table.rows.values()]) {
        if (!row.groups || row.base === null) continue;
        if (row.groups.some((g) => this.groups.has(g))) continue;
        // Eviction is not a server delete: a later re-delivery with the same revision must apply.
        row.base = null;
        row.revision = 0;
        this.persist(row);
        // A sent transaction may already be applied: the server's answer settles it.
        for (const tx of [...(row.transactions ?? [])]) {
          if (tx.sealed && tx.base === null && tx.mode !== "preview") this.settle(tx.id, { clientTransactionId: tx.id, code: "AccessLost", message: `Lost access to ${table.name} ${row.id}` });
        }
        this.recompute(row);
      }
    }
  }

  /** Upserts kept aside for loads in flight reach the viewer only through the groups it still holds. */
  private pruneIgnoredUpserts() {
    const reachable: typeof this.ignoredUpserts = [];
    for (const action of this.ignoredUpserts) {
      if (action.groups && !action.groups.some((g) => this.groups.has(g))) continue;
      if (!action.fieldGroups) {
        reachable.push(action);
        continue;
      }
      const fieldGroups: Record<string, readonly string[]> = {};
      for (const [field, groups] of Object.entries(action.fieldGroups)) {
        const held = groups.filter((g) => this.groups.has(g));
        if (held.length) fieldGroups[field] = held;
      }
      reachable.push({ ...action, fieldGroups });
    }
    this.ignoredUpserts = reachable;
  }

  /** Hides restricted fields the viewer read only through groups it lost. */
  private hideUnreachableFields() {
    for (const table of Object.values(this.tables)) {
      if (table.meta.restrictedFields.length === 0) continue;
      for (const row of table.rows.values()) {
        if (!row.fieldGroups || row.base === null) continue;
        const fieldGroups: Record<string, readonly string[]> = {};
        let hidden = false;
        for (const [field, groups] of Object.entries(row.fieldGroups)) {
          const held = groups.filter((g) => this.groups.has(g));
          if (held.length) fieldGroups[field] = held;
          else hidden = true;
        }
        if (!hidden) continue;
        row.fieldGroups = fieldGroups;
        const base = [...row.base];
        hideRestricted(table.meta, base, fieldGroups);
        row.base = base;
        this.persist(row);
        this.recompute(row);
      }
    }
  }

  private settle(transactionId: string, rejection: TransactionRejection | null) {
    const tx = this.unsettled().find((t) => t.id === transactionId);
    if (!tx) return;
    this.remove(tx);
    if (rejection) this.dropUndoFor(transactionId);
    this.settled.push({ transactionId: transactionId, rejection });
  }

  /**
   * Starts re-fetching a model after `invalidate`; rows the reload doesn't see are dropped by `finishReload`. With
   * `replace` (the server can't catch this replica up, and may have been restored from a backup), the first copy of
   * each row the reload sees replaces the held one whatever their revisions, and the model's deletes and moves are
   * forgotten.
   */
  startReload(model: string, options: { replace?: boolean } = {}): number {
    const table = this.table(model);
    table.generation++;
    if (options.replace) {
      table.replacing = table.generation;
      this.tombstones.delete(model);
      this.moves.delete(model);
    }
    return table.generation;
  }

  finishReload(model: string, generation: number) {
    const table = this.table(model);
    if (table.generation !== generation) return;
    table.replacing = 0;
    for (const row of [...table.rows.values()]) {
      if (!row.base || row.seen === generation) continue;
      row.base = null;
      row.revision = 0;
      this.persist(row);
      this.recompute(row);
    }
  }

  /* --------------------------------------------------------------------------------------------
   * Persistence
   * ------------------------------------------------------------------------------------------ */

  /** Restores persisted state: rows, groups, sync id, then the outbox (re-expanded against the loaded rows). */
  load(state: { readonly rows: Readonly<Record<string, readonly WireRow[]>>; readonly groups: readonly string[]; readonly syncId: string | null; readonly outbox: readonly WireTransaction[] }) {
    for (const table of Object.values(this.tables)) {
      const rows = state.rows[table.name];
      if (rows?.length) this.ingest(table.name, rows, { persist: false });
    }
    for (const g of state.groups) this.groups.add(g);
    this.syncId = state.syncId;
    for (const wire of state.outbox) {
      let tx: LocalTransaction | null;
      try {
        tx = this.commit(wire.clientTransactionId, wire.operations, "replay", wire.clientId);
      } catch {
        // An op that no longer applies locally (e.g. its row is gone) is still sent; the server decides.
        this.begin(wire.clientTransactionId, "replay", wire.clientId);
        for (const op of wire.operations) {
          try {
            this.apply(op);
          } catch {
            this.open!.operations.push(op);
          }
        }
        tx = this.seal();
      }
      if (tx) tx.base = wire.base ?? null;
    }
  }

  /**
   * Forgets everything (sign-out, or the server reports another viewer): rows, pending transactions (settled
   * as `AccessLost`), drafts, undo history, groups, sync id, tombstones and coverage. Emits the removals.
   */
  clear() {
    if (this.open) this.abort();
    for (const table of Object.values(this.tables)) for (const row of [...table.rows.values()]) this.drop(row);
    for (const tx of this.pending.splice(0)) {
      if (tx.mode === "preview") continue;
      this.settled.push({ transactionId: tx.id, rejection: { clientTransactionId: tx.id, code: "AccessLost", message: "local data was cleared" } });
    }
    this.undoStack.length = 0;
    this.redoStack.length = 0;
    this.undoGroupEntry = null;
    this.groups.clear();
    this.syncId = null;
    this.tombstones.clear();
    this.moves.clear();
    this.dropCoverage();
    this.loads.clear();
    this.rowHolders.clear();
    this.ignoredUpserts = [];
    this.persistRows.clear();
    this.persistDeleted = [];
    this.persistMeta = false;
    this.interestFrom = null;
    this.interestVersion++;
  }

  /** Every server-confirmed row (a full storage dump). */
  snapshot(): PersistRow[] {
    const out: PersistRow[] = [];
    for (const table of Object.values(this.tables)) {
      for (const row of table.rows.values()) if (row.base) out.push(persistRow(row));
    }
    return out;
  }
}

function persistRow(row: RowState): PersistRow {
  const out = { model: row.model, id: row.id, row: row.base, revision: row.revision, groups: row.groups };
  return row.fieldGroups ? { ...out, fieldGroups: row.fieldGroups } : out;
}

/** Hides (`undefined`) the restricted fields `fieldGroups` doesn't list; without `fieldGroups` the row is as sent. */
function hideRestricted(meta: ModelMeta, data: unknown[], fieldGroups: FieldGroups | null) {
  if (!fieldGroups) return;
  for (const field of meta.restrictedFields) if (!fieldGroups[field]?.length) data[meta.fieldIndex[field]!] = undefined;
}

export function coverageKey(model: string, field: string | null, key: unknown): string {
  return field === null ? `${model}:*` : `${model}.${field}=${String(key)}`;
}

/** The coverage keys that include a row: its whole model, and the value of each of its load keys. */
function* rowCoverageKeys(table: Table, data: readonly unknown[]): Generator<string> {
  yield coverageKey(table.name, null, null);
  for (const field of table.meta.loadKeys) {
    const value = data[table.meta.fieldIndex[field]!];
    if (value !== null && value !== undefined) yield coverageKey(table.name, field, value);
  }
}

function includesRow(coverage: { has(coverageKey: string): boolean }, table: Table, data: readonly unknown[]): boolean {
  for (const coverageId of rowCoverageKeys(table, data)) if (coverage.has(coverageId)) return true;
  return false;
}
