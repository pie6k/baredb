import type { AnySchema, ModelMeta } from "@clientdb/schema";
import { evaluateRows, type AccessEvaluation, type AccessPlan, type AccessRow, type AccessRowSource, type AccessViewer, type Atom, type Cond, type EvaluateOptions } from "./access";
import { AccessState } from "./accessState";
import { canonicalRow, Digest } from "./digest";
import {
  positionStamp,
  type LoadKey,
  type LoadMode,
  type LoadResult,
  type Operation,
  type Replay,
  type ReplayResult,
  type RevalidateItem,
  type RevalidateRequest,
  type RevalidateResult,
  type RowData,
  type SyncAction,
  type SyncPacket,
  type TransactionRejection,
  type WireRow,
  type WireTransaction,
} from "./protocol";
import { CoreError, assertNotGenerated, toRowArray, toRowObject, withoutGenerated } from "./rows";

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
  /** Restricted fields the viewer can't read (`undefined` in `base`); null when it reads every field. */
  hidden: readonly string[] | null = null;
  /** Effectively archived: its own `archivedAt` is set, or a parent it cascades from (transitively) is archived. */
  archived = false;
  /** Generation of the last replacing reload that saw this row. */
  seen = 0;
  /** `base` as the access plan reads it, built when evaluation first needs it. */
  access: AccessRow | null = null;
  /** Creation order: a table's rows iterate in it. */
  readonly order = nextRowOrder++;

  constructor(
    readonly table: Table,
    readonly id: string,
    public data: unknown[],
    public base: unknown[] | null,
    /** The stream position (or load head) of the server copy in `base`. */
    public stamp: number,
    public visible: boolean,
  ) {}

  get model(): string {
    return this.table.meta.name;
  }
}

let nextRowOrder = 0;

export class Table {
  readonly rows = new Map<string, RowState>();
  /** field → key → rows. Buckets hold every known row (visible or not) keyed by its latest data. */
  readonly indexes = new Map<number, Map<unknown, Set<RowState>>>();
  readonly archivedAt: number;
  visibleCount = 0;
  /** Visible rows that are archived (their own `archivedAt`, or a cascading parent's). */
  archivedCount = 0;
  generation = 0;
  /** The generation of a reload that replaces the server's rows whatever their stamps (0: none). */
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
const EMPTY_CHANGES: ChangeSet = Object.freeze({ rows: [], resets: [], settled: [], drafts: [], coverage: [], tokens: false, requests: [], interest: null, persist: null });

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
  /** The sync id when it was first sent (`WireTransaction.baseSyncId`); null until then. */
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
  readonly stamp: number;
  /** Restricted fields the viewer can't read, when there are any. */
  readonly hidden?: readonly string[];
}

export interface PersistDelta {
  readonly rows: readonly PersistRow[];
  readonly syncId: string | null;
  readonly tokens: readonly string[];
  readonly plan: AccessPlan | null;
}

export interface Settled {
  readonly transactionId: string;
  readonly rejection: TransactionRejection | null;
}

/** A read the replica needs (`POST …/revalidate`): answer it with `Replica.answer(id, result)`, or `retry(id)` when it failed. */
export interface ReplicaRequest {
  readonly id: number;
  readonly request: RevalidateRequest;
}

/** Addresses the stream should now send changes of, and replays of what they received behind the stream. */
export interface InterestDelta {
  readonly add: readonly string[];
  readonly replays: readonly Replay[];
}

export interface ChangeSet {
  readonly rows: readonly RowChange[];
  /** Models that received many new rows at once (bulk ingest): rebuild instead of applying per row. */
  readonly resets: readonly string[];
  readonly settled: readonly Settled[];
  /** Rows whose unsaved draft changed. */
  readonly drafts: readonly RowState[];
  readonly coverage: readonly string[];
  /** The viewer's tokens changed: what the server answered under the old ones (server queries) may be stale. */
  readonly tokens: boolean;
  /** Reads to send (see `ReplicaRequest`). */
  readonly requests: readonly ReplicaRequest[];
  /** New interest for the stream (lazy models), or null. */
  readonly interest: InterestDelta | null;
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

/** A revalidation in flight. `full`: everything held, after a plan change or a pruned log. */
interface RequestRecord {
  readonly id: number;
  readonly items: readonly RevalidateItem[];
  readonly full: boolean;
  /** `requestGeneration` when it was sent. */
  readonly askedAt: number;
}

/** What a revalidation asks for: whole models, coverage keys (re-run), held rows by id. */
interface Scope {
  readonly models: readonly string[];
  readonly keys: readonly string[];
  readonly ids: ReadonlyMap<string, readonly string[]>;
}

/** A replay in flight: the coverage keys and rows of the answer it completes. */
interface ReplayRecord {
  readonly keys: readonly string[];
  readonly rows: readonly { readonly model: string; readonly id: string }[];
}

/** The outcome of a load answer: applied (and the tracked load it recorded), or to be asked again. */
export interface LoadOutcome {
  readonly load: number | null;
  /** Read before the viewer's tokens last changed, under a plan this replica left, or while everything is revalidated: ask again. */
  readonly retry: boolean;
}

interface AccessEvents {
  readonly appeared: readonly string[];
  readonly gained: readonly string[];
  /** Tokens the viewer lost: rows a deny atom kept out may be readable now. */
  readonly lost: readonly string[];
  readonly invalidated: ReadonlySet<string>;
  readonly plan: boolean;
}

const NO_EVENTS: AccessEvents = { appeared: [], gained: [], lost: [], invalidated: new Set(), plan: false };

const rowKey = (model: string, id: string) => `${model}:${id}`;

function splitRowKey(key: string): [string, string] {
  const colon = key.indexOf(":");
  return [key.slice(0, colon), key.slice(colon + 1)];
}

/* ------------------------------------------------------------------------------------------------
 * Replica
 * ---------------------------------------------------------------------------------------------- */

/**
 * The client-side replica as a pure state machine (`spec/replica.md`). No IO, timers, promises or
 * reactivity: shells feed it local transactions, server packets and answers, apply the returned change sets and
 * send the reads it asks for.
 *
 * Server rows carry the stamp of the action or load that brought them, and removals leave tombstones by stamp, so
 * an older copy never overwrites a newer one. The replica evaluates the access plan over its own rows with the
 * viewer's tokens after every batch (`docs/sync-architecture.md` §5.5–§5.8): rows the plan no longer grants are
 * dropped, rows whose parent isn't on the device are staged and read again, and grants, invalidations, new parents
 * and plan changes turn into revalidations.
 */
export class Replica {
  readonly tables: Record<string, Table> = {};
  readonly clientId: string;
  /** The viewer's tokens (as of `syncId`). */
  tokens = new Set<string>();
  syncId: string | null = null;
  /** The access plan the replica evaluates (null: none yet, nothing is evaluated). */
  plan: AccessPlan | null = null;
  /** Hash of the plan the stream says is current; evaluation waits while `plan` is another. */
  planHash: string | null = null;
  private readonly pending: LocalTransaction[] = [];
  private open: LocalTransaction | null = null;
  /** model → id → stamp of the last removal. */
  private readonly tombstones = new Map<string, Map<string, number>>();
  /** `model:id` of rows a read answered as missing or hidden, at the read's stamp. */
  private readonly absent = new Map<string, number>();
  /** Rows applied since the last evaluation. */
  private readonly received = new Set<string>();
  /**
   * Something evaluation reads changed since it last ran: a row appeared or left, a held row's routing changed, the
   * tokens or the plan changed, or a parent became known gone. Otherwise its outcome is the same and it is skipped.
   */
  private accessStale = true;
  /** Evaluation kept up to date incrementally: what changed since it last ran seeds the next run. */
  private accessState: AccessState | null = null;
  /** Everything must be evaluated again (a new plan, rows replaced in bulk). */
  private accessFull = true;
  private readonly accessSeeds = new Set<string>();
  private readonly belowCache = new Map<string, string[]>();
  private readonly childCache = new Map<string, readonly { readonly table: Table; readonly field: number }[]>();
  private readonly tokensGained = new Set<string>();
  private readonly tokensLost = new Set<string>();
  /** Rows kept only through a parent that isn't on the device: read again by id. */
  private readonly staged = new Set<string>();
  /** The stream position at which the tokens last changed: answers read before it are stale. */
  private tokensChangedAt = 0;
  /** The tokens changed in a pull's actions, whose position comes with the pull's end: every answer is stale until then. */
  private tokensChangePending = false;
  /** Where evaluation removals are tombstoned: the position of the stream action just applied. */
  private evaluatedAt = 0;
  /** Stamp of the last full revalidation: answers read before it are stale. */
  private baseline = 0;
  /**
   * Advances with every full revalidation applied and every change of the viewer's tokens. An answer to a request sent
   * in an earlier generation is asked again: read before the full one or before the tokens changed, possibly at the
   * same stamp (a session's claim changes at a position without a log entry), it may hold older rows or tokens. Shells
   * pass it to `finishLoad` as `askedAt`.
   */
  requestGeneration = 0;
  /**
   * Called when an answer shows the session that read it holds other tokens than the stream gave this replica (a claim
   * the requests' session gained or lost, which the open socket's session doesn't know of): the socket should
   * reconnect, so the server resolves its session again.
   */
  onSessionDiverged: (() => void) | null = null;
  /** A full revalidation is pending: stream packets wait for it (`queued`), other answers are asked again after it. */
  awaitingFull = false;
  private readonly queued: SyncPacket[] = [];
  private readonly deferred: RequestRecord[] = [];
  /** Plans this replica moved away from: answers computed under them are asked again. */
  private readonly previousPlans = new Set<string>();
  private readonly knownPlans = new Map<string, AccessPlan>();
  private readonly inFlight = new Map<number, RequestRecord>();
  private nextRequestId = 1;
  private readonly replays = new Map<string, ReplayRecord>();
  private nextReplayId = 1;
  /** Coverage key → the load it stands for. */
  private readonly covered = new Map<string, LoadKey>();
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
  private tokensChanged = false;
  private requests: ReplicaRequest[] = [];
  private interestAdded = new Set<string>();
  private replaysOut: Replay[] = [];
  private persistRows = new Set<RowState>();
  private persistDeleted: PersistRow[] = [];
  private persistMeta = false;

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

  /** The stream position the replica reached (the stamp of `syncId`). */
  get cursor(): number {
    return positionStamp(this.syncId);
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

  private setTombstone(model: string, id: string, stamp: number) {
    let byId = this.tombstones.get(model);
    if (!byId) this.tombstones.set(model, (byId = new Map()));
    byId.set(id, Math.max(stamp, byId.get(id) ?? 0));
  }

  /** Returns everything that changed since the last call. */
  take(): ChangeSet {
    if (
      this.changed.size === 0 &&
      this.resets.size === 0 &&
      this.settled.length === 0 &&
      this.drafts.size === 0 &&
      this.coverageChanged.size === 0 &&
      !this.tokensChanged &&
      this.requests.length === 0 &&
      this.interestAdded.size === 0 &&
      this.replaysOut.length === 0 &&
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
      persist = { rows: out, syncId: this.syncId, tokens: [...this.tokens].sort(), plan: this.plan };
    }
    const interest = this.interestAdded.size || this.replaysOut.length ? { add: [...this.interestAdded], replays: this.replaysOut } : null;
    const result: ChangeSet = {
      rows,
      resets: [...this.resets],
      settled: this.settled,
      drafts: [...this.drafts],
      coverage: [...this.coverageChanged],
      tokens: this.tokensChanged,
      requests: this.requests,
      interest,
      persist,
    };
    this.changed = new Map();
    this.resets = new Set();
    this.settled = [];
    this.drafts = new Set();
    this.coverageChanged = new Set();
    this.tokensChanged = false;
    this.requests = [];
    this.interestAdded = new Set();
    this.replaysOut = [];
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
    row.table.archivedCount += next ? 1 : -1;
    for (const child of row.table.meta.cascadingChildren) {
      const childTable = this.tables[child.source]!;
      for (const c of childTable.bucket(childTable.meta.fieldIndex[child.fk]!, row.id)) this.updateArchived(c);
    }
  }

  private drop(row: RowState) {
    if (row.base) this.accessChanged(rowKey(row.model, row.id));
    if (row.visible) this.setVisible(row, row.data, false);
    else this.touch(row);
    const table = row.table;
    for (const [field, index] of table.indexes) removeFromBucket(index, row, row.data[field]);
    table.rows.delete(row.id);
  }

  private newRow(table: Table, id: string, data: unknown[], base: unknown[] | null, stamp: number): RowState {
    const row = new RowState(table, id, data, base, stamp, false);
    table.rows.set(id, row);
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

  /** A row created here is held from now on: the stream must send a lazy model's row its changes (the confirming upsert first). */
  private wantCreated(row: RowState) {
    if (!row.base && this.isLazy(row.table.meta)) this.interestAdded.add(rowKey(row.table.name, row.id));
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
        this.wantCreated(row);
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
          this.wantCreated(row);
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
    return this.unsettled().map((tx) => ({ clientId: tx.clientId, clientTransactionId: tx.id, operations: tx.operations, ...(tx.base === null ? {} : { baseSyncId: tx.base }) }));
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
      if (this.isLazy(this.table(model).meta)) for (const address of this.keyAddresses(coverageId)) this.interestAdded.add(address);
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

  private dropCoverage() {
    for (const coverageId of this.covered.keys()) this.coverageChanged.add(coverageId);
    this.covered.clear();
    this.permanent.clear();
    this.keyHolders.clear();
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
      this.persistDeleted.push({ model: table.name, id: row.id, row: null, stamp: 0 });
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
   * The answer to a load (`result`, null when it failed), read at `result.stamp`; the shell applies it once the
   * stream reached that stamp (S22). Marks its load keys covered and applies its rows. Held rows of a key it
   * completes that it doesn't return, and that the server sent at or before its stamp, are gone. An answer read
   * before the viewer's tokens last changed, under a plan this replica left, or while a full revalidation is pending
   * is not applied: ask again (`retry`). With `trackLoads`, `load` is the tracked load it recorded (`into`: add to
   * that one while it exists).
   */
  finishLoad(result: LoadResult | null, options: { into?: number; ids?: { readonly model: string; readonly ids: readonly string[] }; askedAt?: number } = {}): LoadOutcome {
    if (!result) return { load: null, retry: false };
    if (result.plan) this.rememberPlan(result.plan);
    if (this.awaitingFull || this.stale(result.stamp, result.planHash) || (options.askedAt ?? this.requestGeneration) < this.requestGeneration) return { load: null, retry: true };
    const record = this.trackLoads ? this.recordLoad(options.into) : null;
    for (const load of result.covered) this.cover(load.model, load.field, load.key, record);
    const answered = new Set<RowState>();
    const appeared: string[] = [];
    const rows: { model: string; id: string }[] = [];
    for (const action of result.actions) {
      if (action.type !== "upsert") continue;
      if (this.applyUpsert(action, result.stamp, true, false)) appeared.push(rowKey(action.model, action.id));
      const row = this.tables[action.model]?.rows.get(action.id);
      if (row?.base) {
        answered.add(row);
        rows.push({ model: action.model, id: action.id });
        if (record) this.holdRow(record, row);
      }
    }
    for (const load of result.covered) this.dropMissing(load, answered, result.stamp);
    if (options.ids) {
      const returned = new Set(rows.filter((row) => row.model === options.ids!.model).map((row) => row.id));
      for (const id of options.ids.ids) if (!returned.has(id)) this.removeHeld(options.ids.model, id, result.stamp, true);
    }
    const keys = result.covered.map((load) => coverageKey(load.model, load.field, load.key));
    this.replaySince(result.stamp, result.tokens, keys, rows);
    this.checkSession(result.tokens, result.stamp);
    const { gained, lost } = this.adoptTokens(result.tokens, false);
    this.settleAccess({ ...NO_EVENTS, appeared, gained, lost });
    const tracked = record && (record.keys.size || record.rows.size) ? record : null;
    if (record && !tracked) this.loads.delete(record.id);
    return { load: tracked && this.loads.has(tracked.id) ? tracked.id : null, retry: false };
  }

  /** Whether an answer read at `stamp` under `planHash` must be asked again (S2, S17). */
  private stale(stamp: number, planHash: string): boolean {
    return this.tokensChangePending || stamp < this.tokensChangedAt || stamp < this.baseline || this.previousPlans.has(planHash);
  }

  /** The stream reached `syncId`; a token change waiting for its position takes this one. */
  private moveTo(syncId: string) {
    this.syncId = syncId;
    this.persistMeta = true;
    this.positionTokenChange();
  }

  /**
   * A token change waiting for its position takes the cursor: the stream confirmed it, at this position or past it
   * (a pull ends at the position it started from when nothing was logged meanwhile).
   */
  private positionTokenChange() {
    if (!this.tokensChangePending) return;
    this.tokensChangePending = false;
    this.tokensChangedAt = this.cursor;
  }

  private dropMissing(load: LoadKey, answered: ReadonlySet<RowState>, stamp: number) {
    const table = this.tables[load.model];
    if (!table) return;
    const field = load.field === null ? -1 : table.meta.fieldIndex[load.field];
    if (field === undefined) return;
    let candidates: Iterable<RowState>;
    if (field === -1) candidates = [...table.rows.values()];
    else if (field === 0) candidates = [table.rows.get(String(load.key))].filter((row) => row !== undefined);
    else candidates = [...table.bucket(field, load.key), ...[...table.rows.values()].filter((row) => row.transactions)];
    for (const row of candidates) {
      if (row.base === null || row.stamp > stamp || answered.has(row)) continue;
      if (field !== -1 && row.base[field] !== load.key) continue;
      this.removeHeld(load.model, row.id, stamp, false);
    }
  }

  /* --------------------------------------------------------------------------------------------
   * Server input
   * ------------------------------------------------------------------------------------------ */

  /**
   * The session's tokens and access plan, from a bootstrap's `meta` (rows follow with `ingest`, then a `receive` of
   * the bootstrap's position evaluates).
   */
  setAccess(access: { readonly tokens: readonly string[]; readonly planHash: string; readonly plan?: AccessPlan | undefined }) {
    if (access.plan) this.knownPlans.set(access.plan.hash, access.plan);
    this.adoptPlan(access.planHash);
    const next = new Set(access.tokens);
    if (next.size !== this.tokens.size || [...next].some((token) => !this.tokens.has(token))) {
      this.tokensMoved([...next].filter((token) => !this.tokens.has(token)), [...this.tokens].filter((token) => !next.has(token)));
      this.tokens = next;
      this.tokensChanged = true;
    }
    this.persistMeta = true;
  }

  /**
   * Bulk rows from a bootstrap or local storage: `[...fields, stamp]`, then the names of the hidden restricted fields.
   * A held row updates only from a newer stamp (or the same one, read again). Takes ownership of the arrays (they
   * become row data, truncated to the fields).
   */
  ingest(model: string, rows: readonly WireRow[], options: { persist?: boolean } = {}) {
    const table = this.tables[model];
    if (!table) return;
    const width = table.meta.fieldNames.length;
    const persist = options.persist !== false;
    let added = false;
    for (const wire of rows) {
      const data = wire as unknown[];
      const stamp = (data[width] as number | undefined) ?? 0;
      const hidden = (data[width + 1] as string[] | null | undefined) ?? null;
      if (data.length > width) data.length = width;
      const existed = table.rows.get(data[0] as string)?.base != null;
      if (this.applyServerRow(table, data[0] as string, data, stamp, hidden, true, false, persist) && !existed) added = true;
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

  /** Marks a row the server sent; returns whether a replacing reload sees it for the first time (its copy wins whatever the stamps). */
  private sighted(row: RowState): boolean {
    const table = row.table;
    const replace = table.replacing !== 0 && table.replacing === table.generation && row.seen !== table.generation;
    row.seen = table.generation;
    return replace;
  }

  private applyUpsert(action: Extract<SyncAction, { type: "upsert" }>, stamp: number, authoritative: boolean, fromStream: boolean): boolean {
    const table = this.tables[action.model];
    if (!table) return false;
    return this.applyServerRow(table, action.id, action.row as unknown[], stamp, action.hidden ?? null, authoritative, fromStream, true);
  }

  /**
   * Applies a server copy of a row read at `stamp`. Older than the held copy or a removal it loses; at the same stamp
   * only an answer (`authoritative`) wins. A lazy model's row the stream pushes is kept only when a coverage key
   * includes it (`fromStream`). Returns true when the row appeared on the device, or its routing changed (its held
   * subtree is then revalidated).
   */
  private applyServerRow(table: Table, id: string, data: unknown[], stamp: number, hidden: readonly string[] | null, authoritative: boolean, fromStream: boolean, persist: boolean): boolean {
    const model = table.name;
    const meta = table.meta;
    let row = table.rows.get(id);
    const replace = row ? this.sighted(row) : table.replacing !== 0 && table.replacing === table.generation;
    if (!replace) {
      const tomb = this.tombstone(model, id);
      if (tomb !== undefined && (tomb > stamp || (tomb === stamp && !authoritative))) return false;
      if (row?.base && (row.stamp > stamp || (row.stamp === stamp && !authoritative))) return false;
    }
    // A row with pending local writes (a create) is held too: the stream brings its confirmed copy.
    if (fromStream && this.isLazy(meta) && !row?.base && !row?.transactions && !this.wanted(table, data)) return false;
    if (hidden?.length) for (const field of hidden) data[meta.fieldIndex[field]!] = undefined;
    const key = rowKey(model, id);
    this.absent.delete(key);
    this.received.add(key);
    const previous = row?.base ?? null;
    if (!row) {
      row = this.newRow(table, id, data, data, stamp);
      row.seen = table.generation;
      row.hidden = hidden?.length ? hidden : null;
      if (persist) this.persist(row);
      this.setVisible(row, data, true);
      this.archiveChildren(row);
    } else {
      row.base = data;
      row.stamp = stamp;
      row.hidden = hidden?.length ? hidden : null;
      row.access = null;
      if (persist) this.persist(row);
      this.recompute(row);
      this.archiveChildren(row);
    }
    if (previous === null) {
      if (this.isLazy(meta)) this.interestAdded.add(key);
      this.accessChanged(key);
      return true;
    }
    const routing = this.routingChanged(model, previous, data);
    if (routing) this.accessChanged(key);
    return routing;
  }

  /** The server removed the row (deleted, or out of the viewer's reach) at `stamp`. */
  private applyServerDelete(model: string, id: string, stamp: number) {
    const table = this.tables[model];
    if (!table) return;
    const row = table.rows.get(id);
    if (row?.base && row.stamp > stamp) return;
    this.setTombstone(model, id, stamp);
    this.staged.delete(rowKey(model, id));
    this.accessChanged(rowKey(model, id));
    if (row?.base) this.dropBase(row);
    else this.persistDeleted.push({ model, id, row: null, stamp });
  }

  /** The server copy is gone; a pending transaction on it that the server may already have applied settles as `AccessLost`. */
  private dropBase(row: RowState, accessLost = false, evaluated = false) {
    // A row evaluation removed was evaluated already: only rows reaching it are evaluated again (a parent gone from
    // the device reads differently from one present and unreadable). The next evaluation still runs (and stages).
    const key = rowKey(row.model, row.id);
    if (evaluated && !this.accessState?.hasChildren(key)) {
      this.accessState?.forget([key]);
      this.accessStale = true;
    } else this.accessChanged(key);
    row.base = null;
    row.access = null;
    row.hidden = null;
    this.persist(row);
    if (accessLost) {
      for (const tx of [...(row.transactions ?? [])]) {
        if (tx.sealed && tx.base === null && tx.mode !== "preview") this.settle(tx.id, { clientTransactionId: tx.id, code: "AccessLost", message: `Lost access to ${row.model} ${row.id}` });
      }
    }
    this.recompute(row);
  }

  /** Removes a held row an answer read at `stamp` doesn't return (unless a newer copy arrived since); `absent` marks an id never held. */
  private removeHeld(model: string, id: string, stamp: number, absent: boolean) {
    const row = this.tables[model]?.rows.get(id);
    const key = rowKey(model, id);
    this.staged.delete(key);
    if (!row?.base) {
      if (absent) {
        this.absent.set(key, stamp);
        this.accessChanged(key);
      }
      return;
    }
    if (row.stamp > stamp) return;
    this.setTombstone(model, id, stamp);
    this.dropBase(row, true);
  }

  /** Lazy: whether an unrequested pushed row belongs on the device (a coverage key includes it, or it is the parent of a covered collection). */
  private wanted(table: Table, data: readonly unknown[]): boolean {
    if (this.covered.size === 0) return false;
    if (includesRow(this.covered, table, data)) return true;
    for (const load of this.covered.values()) {
      if (load.field !== null && String(load.key) === data[0] && relationTo(this.tables[load.model]!.meta, load.field, table.name)) return true;
    }
    return false;
  }

  /** Applies a stream packet (live or pulled). While a full revalidation is pending, packets wait for its answer. */
  receive(packet: SyncPacket) {
    if (packet.plan) this.knownPlans.set(packet.plan.hash, packet.plan);
    if (this.awaitingFull) {
      this.queued.push(packet);
      return;
    }
    const appeared: string[] = [];
    const gained: string[] = [];
    const lost: string[] = [];
    const invalidated = new Set<string>();
    let plan = false;
    let tokens = false;
    this.evaluatedAt = this.cursor;
    for (const action of packet.actions) {
      switch (action.type) {
        case "upsert":
          this.evaluatedAt = action.stamp;
          if (this.applyUpsert(action, action.stamp, false, true)) appeared.push(rowKey(action.model, action.id));
          break;
        case "delete":
          this.evaluatedAt = action.stamp;
          this.applyServerDelete(action.model, action.id, action.stamp);
          // A removed parent cascades now, before later actions could make its dependents look supported again.
          if (this.hasDependents(action.model, action.id)) this.removeUnreadable();
          break;
        case "tokens":
          tokens = true;
          for (const token of action.add) {
            if (!this.tokens.has(token)) gained.push(token);
            this.tokens.add(token);
          }
          for (const token of action.remove) if (this.tokens.delete(token)) lost.push(token);
          this.tokensMoved(action.add, action.remove);
          this.tokensChanged = true;
          this.persistMeta = true;
          // What depended on a lost token goes now: if it comes back in the same batch, actions routed while it was gone never reached this replica.
          if (action.remove.length) this.removeUnreadable();
          break;
        case "invalidate":
          // `lazyOnly`: rows that may have become readable through a parent; held whole, a model gets them with the parent.
          for (const model of action.models) if (!action.lazyOnly || (this.tables[model] && this.isLazy(this.tables[model]!.meta))) invalidated.add(model);
          break;
        case "plan":
          this.adoptPlan(action.hash);
          plan = true;
          break;
      }
    }
    for (const id of packet.confirmed ?? []) this.settle(id, null);
    for (const rejection of packet.rejected ?? []) this.settle(rejection.clientTransactionId, rejection);
    if (tokens && packet.syncId === null) this.tokensChangePending = true;
    if (packet.syncId !== null && positionStamp(packet.syncId) >= this.cursor && packet.syncId !== this.syncId) this.moveTo(packet.syncId);
    else if (packet.syncId !== null && positionStamp(packet.syncId) >= this.cursor) this.positionTokenChange();
    if (tokens && packet.syncId !== null) this.tokensChangedAt = this.cursor;
    this.evaluatedAt = this.cursor;
    this.settleAccess({ appeared, gained, lost, invalidated, plan });
  }

  /** The stream reached `syncId` without anything for this replica (a barrier's answer). */
  advance(syncId: string) {
    if (this.awaitingFull || positionStamp(syncId) < this.cursor) return;
    if (positionStamp(syncId) === this.cursor) this.positionTokenChange();
    else this.moveTo(syncId);
  }

  /** A plan an answer carried (the server's, when the client named another): adopted if it is the one this replica moved to without having it. */
  private rememberPlan(plan: AccessPlan) {
    this.knownPlans.set(plan.hash, plan);
    if (plan.hash === this.planHash && this.plan !== plan) this.adoptPlan(plan.hash);
  }

  private adoptPlan(hash: string) {
    if (this.planHash !== hash) this.accessAll();
    if (this.planHash !== null && this.planHash !== hash) this.previousPlans.add(this.planHash);
    this.planHash = hash;
    const plan = this.knownPlans.get(hash);
    if (plan && this.plan !== plan) {
      this.plan = plan;
      this.persistMeta = true;
      this.accessAll();
    }
  }

  private hasDependents(model: string, id: string): boolean {
    for (const table of Object.values(this.tables)) {
      for (const relation of Object.values(table.meta.forward)) {
        if (relation.target !== model) continue;
        for (const row of table.bucket(table.meta.fieldIndex[relation.fk]!, id)) if (row.base) return true;
      }
    }
    return false;
  }

  /* --------------------------------------------------------------------------------------------
   * Evaluation
   * ------------------------------------------------------------------------------------------ */

  /** The viewer's id, from its `user|<id>` token (null: anonymous). */
  private get viewerId(): string | null {
    for (const token of this.tokens) if (token.startsWith("user|")) return token.slice(5);
    return null;
  }

  /**
   * Whether a parent is known gone for a row: a read answered it missing, or the server removed it, at or after the
   * row's own copy. A row the server sent later was readable then, so its parent may be back: fetched, not failed.
   */
  private blocked(model: string, id: string, childModel: string, childId: string): boolean {
    if (this.tables[model]?.rows.get(id)?.base) return false;
    const gone = Math.max(this.absent.get(rowKey(model, id)) ?? -1, this.tombstone(model, id) ?? -1);
    if (gone < 0) return false;
    const child = this.tables[childModel]?.rows.get(childId);
    return !child?.base || child.stamp <= gone;
  }

  /** A row appeared, left or changed what evaluation reads of it (or a parent became known gone). */
  private accessChanged(key: string) {
    this.accessStale = true;
    this.accessSeeds.add(key);
  }

  private accessAll() {
    this.accessStale = true;
    this.accessFull = true;
  }

  private tokensMoved(gained: readonly string[], lost: readonly string[]) {
    this.accessStale = true;
    if (gained.length || lost.length) this.requestGeneration++;
    for (const token of gained) if (!this.tokensLost.delete(token)) this.tokensGained.add(token);
    for (const token of lost) if (!this.tokensGained.delete(token)) this.tokensLost.add(token);
  }

  /** Held server rows as the plan reads them. */
  private accessSource(): AccessRowSource {
    const tables = this.tables;
    const access = (row: RowState) => (row.access ??= toRowObject(row.table.meta, row.base!));
    return {
      *rows(model) {
        const table = tables[model];
        if (table) for (const row of table.rows.values()) if (row.base) yield access(row);
      },
      get(model, id) {
        const row = tables[model]?.rows.get(id);
        return row?.base ? access(row) : undefined;
      },
    };
  }

  /**
   * Evaluates the plan over the held rows, incrementally: `changed` are the rows whose visibility or readable fields
   * may differ from the last run (null: every row). Null without the current plan or when nothing changed.
   */
  private evaluate(): { readonly evaluation: AccessEvaluation; readonly changed: ReadonlySet<string> | null } | null {
    const plan = this.plan;
    if (!plan || plan.hash !== this.planHash || !this.accessStale) return null;
    this.accessStale = false;
    const source = this.accessSource();
    const viewer = { id: this.viewerId, tokens: this.tokens };
    // An edge to a parent known gone fails; a token the row names through the same foreign key still holds.
    const options = { absentParentPasses: true, knownAbsent: (model: string, id: string, childModel: string, childId: string) => this.blocked(model, id, childModel, childId) };
    let changed: Set<string> | null = null;
    if (this.accessFull || this.accessState?.plan !== plan) {
      this.accessState = new AccessState(plan);
      this.accessState.full(source, viewer, options);
    } else {
      const fieldsOnly = new Set<string>();
      const seeds = this.accessState.tokenSeeds(source, this.tokensGained, this.tokensLost, fieldsOnly);
      for (const key of this.accessSeeds) seeds.add(key);
      changed = this.accessState.update(seeds, source, viewer, options, fieldsOnly);
      if (Replica.verifyAccess) this.verifyAccess(plan, source, viewer, options);
    }
    this.accessFull = false;
    this.accessSeeds.clear();
    this.tokensGained.clear();
    this.tokensLost.clear();
    this.received.clear();
    return { evaluation: this.accessState.evaluation, changed };
  }

  /** @internal Tests: every incremental evaluation is compared with a full one, and a difference throws. */
  static verifyAccess = false;

  private verifyAccess(plan: AccessPlan, source: AccessRowSource, viewer: AccessViewer, options: EvaluateOptions) {
    const dump = (evaluation: AccessEvaluation) =>
      JSON.stringify({
        rows: Object.entries(evaluation.rows).map(([model, ids]) => [model, [...ids].sort()]),
        pending: [...evaluation.pending].sort(),
        fields: Object.entries(evaluation.fields).map(([model, byId]) => [model, [...byId].map(([id, fields]) => [id, [...fields].sort()]).sort()]),
      });
    const full = dump(evaluateRows(plan, source, viewer, options));
    const incremental = dump(this.accessState!.evaluation);
    if (full !== incremental) throw new CoreError("Validation", `incremental access evaluation differs from a full one:\nfull ${full}\nincremental ${incremental}`);
  }

  /** The removal half of `settleAccess`: rows and fields the plan no longer grants are dropped. */
  private removeUnreadable() {
    const evaluated = this.evaluate();
    if (!evaluated) return;
    this.stage(evaluated.evaluation);
    this.dropUnreadable(evaluated.evaluation, evaluated.changed);
  }

  /**
   * Rows evaluation removed are unreadable as of the stream position just applied: an answer read before it can't
   * bring them back (they may have been routed elsewhere since), later answers and actions can (S20).
   */
  private dropUnreadable(evaluation: AccessEvaluation, changed: ReadonlySet<string> | null) {
    const at = Math.max(this.evaluatedAt, this.cursor);
    const check = (row: RowState) => {
      if (!row.base) return;
      const table = row.table;
      if (!evaluation.rows[table.name]?.has(row.id)) {
        this.setTombstone(table.name, row.id, at);
        this.dropBase(row, true, true);
        return;
      }
      const restricted = table.meta.restrictedFields;
      if (!restricted.length) return;
      const fields = evaluation.fields[table.name]?.get(row.id);
      const hide = restricted.filter((field) => !fields?.has(field) && !row.hidden?.includes(field));
      if (!hide.length) return;
      const base = [...row.base];
      for (const field of hide) base[table.meta.fieldIndex[field]!] = undefined;
      row.base = base;
      row.access = null;
      row.hidden = [...(row.hidden ?? []), ...hide];
      this.persist(row);
      this.recompute(row);
    };
    if (changed) {
      // In the order a full pass visits them: by model, then table order.
      const byModel = new Map<string, RowState[]>();
      for (const key of changed) {
        const [model, id] = splitRowKey(key);
        const row = this.tables[model]?.rows.get(id);
        if (!row || !evaluation.rows[model]) continue;
        const list = byModel.get(model);
        if (list) list.push(row);
        else byModel.set(model, [row]);
      }
      for (const model of Object.keys(evaluation.rows)) for (const row of (byModel.get(model) ?? []).sort((a, b) => a.order - b.order)) check(row);
      return;
    }
    for (const model of Object.keys(evaluation.rows)) {
      const table = this.tables[model];
      if (table) for (const row of [...table.rows.values()]) check(row);
    }
  }


  /**
   * Staged rows: kept only through a parent that isn't on the device (never shipped: not removed, not known missing).
   * While that support was uncertain the row's own changes may have been routed elsewhere, so the row itself is read
   * again by id (the answer brings its parents) and the answer decides (S12).
   */
  private stage(evaluation: AccessEvaluation) {
    for (const key of [...this.staged]) if (!evaluation.pending.has(key)) this.staged.delete(key);
    const reread = new Map<string, string[]>();
    for (const key of evaluation.pending) {
      if (this.staged.has(key)) continue;
      this.staged.add(key);
      const [model, id] = splitRowKey(key);
      const ids = reread.get(model);
      if (ids) ids.push(id);
      else reread.set(model, [id]);
    }
    if (reread.size) this.sendRevalidation({ models: [], keys: [], ids: reread }, false);
  }

  /** After a batch: evaluation, then the reads it calls for (missing parents, grants, invalidations, new parents, a new plan). */
  private settleAccess(events: AccessEvents) {
    const evaluated = this.evaluate();
    if (evaluated) {
      const { evaluation } = evaluated;
      this.stage(evaluation);
      this.dropUnreadable(evaluation, evaluated.changed);
      const missing = new Map<string, Set<string>>();
      for (const key of evaluation.pending) {
        const [model, id] = splitRowKey(key);
        const row = this.tables[model]?.rows.get(id);
        if (!row?.base) continue;
        for (const relation of Object.values(row.table.meta.forward)) {
          const parentId = row.base[row.table.meta.fieldIndex[relation.fk]!];
          if (parentId == null) continue;
          // A parent read missing at or after the row's copy stays missing; one read missing before it is asked again.
          if (this.tables[relation.target]?.rows.get(String(parentId))?.base || (this.absent.get(rowKey(relation.target, String(parentId))) ?? -1) >= row.stamp) continue;
          let ids = missing.get(relation.target);
          if (!ids) missing.set(relation.target, (ids = new Set()));
          ids.add(String(parentId));
        }
      }
      if (missing.size) this.request([...missing].map(([model, ids]) => ({ ids: { model, ids: [...ids] } })), false);
    }
    if (events.plan) {
      // A new plan: earlier actions were routed under the old one; nothing more applies until everything is read again.
      this.requestFullRevalidation(true);
      return;
    }
    const lifted = this.deniedModels(events.lost);
    if (events.invalidated.size || lifted.size) this.requestRevalidation([...new Set([...events.invalidated, ...lifted])]);
    if (events.gained.length) {
      const whole = this.wholeModels();
      const gained = new Set(events.gained);
      const heldBefore = [...this.tokens].filter((token) => !gained.has(token)).sort();
      if (whole.length) for (const token of events.gained) this.request([{ token, models: whole, heldBefore }], false);
      const lazy = this.lazyModels();
      if (lazy.length) this.requestRevalidation(lazy);
    }
    // Rows that appeared: the eager models below them, their held subtrees and the collections under them, read in
    // one request each per batch (a load or catch-up can bring thousands).
    const appeared = [...new Set(events.appeared)].filter((key) => {
      const [model, id] = splitRowKey(key);
      return !!this.tables[model]?.rows.get(id)?.base;
    });
    if (!appeared.length) return;
    const subtrees: RevalidateItem[] = [];
    const ids = new Map<string, string[]>();
    const wanted = new Set(appeared);
    for (const key of appeared) {
      const [model, id] = splitRowKey(key);
      const whole = this.modelsBelow(model).filter((below) => !this.isLazy(this.tables[below]!.meta) && !this.tables[below]!.meta.serverOnly);
      if (whole.length) subtrees.push({ subtree: { model, id }, models: whole });
      for (const [below, list] of this.heldSubtree(model, id)) {
        const held = ids.get(below);
        if (held) held.push(...list);
        else ids.set(below, [...list]);
      }
    }
    const keys: string[] = [];
    for (const [coverageId, load] of this.covered) {
      if (load.field === null) continue;
      const target = relationTarget(this.tables[load.model]!.meta, load.field);
      if (target && wanted.has(rowKey(target, String(load.key)))) keys.push(coverageId);
    }
    if (subtrees.length) this.request(subtrees, false);
    if (keys.length || ids.size) this.sendRevalidation({ models: [], keys, ids }, false);
  }

  /** Models a deny atom on one of these tokens' kinds keeps rows out of, and the models below them. */
  private deniedModels(tokens: readonly string[]): Set<string> {
    const out = new Set<string>();
    if (!tokens.length || !this.plan) return out;
    const kinds = new Set(tokens.map((token) => token.slice(0, token.lastIndexOf("|"))));
    for (const [model, access] of Object.entries(this.plan.models)) {
      const denies = access.read.some((term) => term.atoms.some((atom) => atom.type === "deny" && kinds.has(atom.token.type === "claim" ? `claim:${atom.token.name}` : atom.token.kind)));
      if (!denies || !this.tables[model]) continue;
      out.add(model);
      for (const below of this.modelsBelow(model)) out.add(below);
    }
    return out;
  }

  /** Synced models held whole (every row the viewer reads). */
  private wholeModels(): string[] {
    return Object.values(this.tables)
      .filter((table) => !table.meta.serverOnly && !this.isLazy(table.meta))
      .map((table) => table.name);
  }

  /** Models with rows below a row of `model` through foreign keys, transitively. */
  private modelsBelow(model: string): string[] {
    let below = this.belowCache.get(model);
    if (below) return below;
    const out = new Set<string>();
    const pending = [model];
    while (pending.length) {
      const parent = pending.pop()!;
      for (const { table } of this.childRelations(parent)) {
        if (out.has(table.name)) continue;
        out.add(table.name);
        pending.push(table.name);
      }
    }
    this.belowCache.set(model, (below = [...out]));
    return below;
  }

  /** Relations pointing at `model`: each child table and the index of its foreign key. */
  private childRelations(model: string): readonly { readonly table: Table; readonly field: number }[] {
    const cached = this.childCache.get(model);
    if (cached) return cached;
    const children: { readonly table: Table; readonly field: number }[] = [];
    for (const table of Object.values(this.tables)) for (const relation of Object.values(table.meta.forward)) if (relation.target === model) children.push({ table, field: table.meta.fieldIndex[relation.fk]! });
    this.childCache.set(model, children);
    return children;
  }

  private lazyModels(): string[] {
    return Object.values(this.tables)
      .filter((table) => !table.meta.serverOnly && this.isLazy(table.meta))
      .map((table) => table.name);
  }

  /** Held rows below a row through foreign keys, transitively. */
  private heldSubtree(model: string, id: string): Map<string, string[]> {
    const out = new Map<string, string[]>();
    const seen = new Set([rowKey(model, id)]);
    const pending: [string, string][] = [[model, id]];
    for (let next = 0; next < pending.length; next++) {
      const [parentModel, parentId] = pending[next]!;
      for (const { table, field } of this.childRelations(parentModel)) {
        for (const row of table.bucket(field, parentId)) {
          if (!row.base || seen.has(rowKey(table.name, row.id))) continue;
          seen.add(rowKey(table.name, row.id));
          const ids = out.get(table.name);
          if (ids) ids.push(row.id);
          else out.set(table.name, [row.id]);
          pending.push([table.name, row.id]);
        }
      }
    }
    return out;
  }

  /** A held row's routing columns (what the plan reads on it) changed: it may have left reach and come back between two states this replica saw. */
  private routingChanged(model: string, previous: readonly unknown[], next: readonly unknown[]): boolean {
    const plan = this.plan;
    if (!plan) return false;
    const meta = this.tables[model]!.meta;
    for (const field of routingFields(plan, model)) {
      const index = meta.fieldIndex[field];
      if (index !== undefined && !Object.is(previous[index], next[index])) return true;
    }
    for (const field of parentConditionFields(plan, model)) {
      const index = meta.fieldIndex[field];
      if (index !== undefined && !Object.is(previous[index], next[index])) return true;
    }
    return false;
  }

  /* --------------------------------------------------------------------------------------------
   * Revalidation
   * ------------------------------------------------------------------------------------------ */

  /** Revalidates everything held (a plan change, or a log pruned past this replica). `blocking`: stream packets wait for it. */
  requestFullRevalidation(blocking = true) {
    if (blocking) this.awaitingFull = true;
    const ids = new Map<string, string[]>();
    for (const table of Object.values(this.tables)) {
      if (!this.isLazy(table.meta)) continue;
      const held = [...table.rows.values()].filter((row) => row.base).map((row) => row.id);
      if (held.length) ids.set(table.name, held);
    }
    this.sendRevalidation({ models: this.wholeModels(), keys: [...this.covered.keys()].filter((key) => this.isLazy(this.tables[this.covered.get(key)!.model]!.meta)), ids }, true);
  }

  /** Revalidates what is held of these models: eager ones whole, lazy ones by coverage key and held id. */
  requestRevalidation(models: readonly string[]) {
    const ids = new Map<string, string[]>();
    const whole: string[] = [];
    for (const model of models) {
      const table = this.tables[model];
      if (!table) continue;
      if (!this.isLazy(table.meta)) {
        whole.push(model);
        continue;
      }
      const held = [...table.rows.values()].filter((row) => row.base).map((row) => row.id);
      if (held.length) ids.set(model, held);
    }
    const keys = [...this.covered.entries()].filter(([, load]) => models.includes(load.model) && this.isLazy(this.tables[load.model]!.meta)).map(([key]) => key);
    this.sendRevalidation({ models: whole, keys, ids }, false);
  }

  /** Builds the request's items; the held rows of each key are read again by id too (a row a key no longer returns may have moved, S19). */
  private sendRevalidation(scope: Scope, full: boolean) {
    const ids = new Map<string, Set<string>>([...scope.ids].map(([model, list]) => [model, new Set(list)]));
    const items: RevalidateItem[] = scope.models.map((model) => ({ key: { model, field: null, key: null } }));
    for (const coverageId of scope.keys) {
      const load = this.covered.get(coverageId);
      if (!load) continue;
      items.push({ key: load });
      if (load.field === null) continue;
      const table = this.tables[load.model]!;
      const index = table.meta.fieldIndex[load.field]!;
      for (const row of table.rows.values()) {
        if (!row.base || row.base[index] !== load.key) continue;
        let list = ids.get(load.model);
        if (!list) ids.set(load.model, (list = new Set()));
        list.add(row.id);
      }
    }
    for (const [model, list] of ids) if (list.size) items.push({ ids: { model, ids: [...list] } });
    // A full revalidation is sent even when nothing is held: its answer is where the stream resumes.
    if (!items.length && !full) return;
    this.request(items, full);
  }

  private request(items: readonly RevalidateItem[], full: boolean) {
    const record: RequestRecord = { id: this.nextRequestId++, items, full, askedAt: this.requestGeneration };
    this.inFlight.set(record.id, record);
    this.requests.push({ id: record.id, request: this.revalidateRequest(record) });
  }

  private revalidateRequest(record: RequestRecord): RevalidateRequest {
    const digests: Record<string, string> = {};
    record.items.forEach((item, index) => {
      const held = this.itemRows(item);
      if (held) digests[String(index)] = this.digest(held);
    });
    return { items: record.items, ...(Object.keys(digests).length ? { digests } : {}) };
  }

  /** The held server rows an item's answer covers (null for items the server can't compare: token scopes and subtrees). */
  private itemRows(item: RevalidateItem): RowState[] | null {
    if ("key" in item) {
      const table = this.tables[item.key.model];
      if (!table) return [];
      const index = item.key.field === null ? -1 : table.meta.fieldIndex[item.key.field];
      if (index === undefined) return [];
      return [...table.rows.values()].filter((row) => row.base && (index === -1 || row.base[index] === item.key.key));
    }
    if ("ids" in item) {
      const table = this.tables[item.ids.model];
      if (!table) return [];
      return item.ids.ids.map((id) => table.rows.get(id)).filter((row): row is RowState => !!row?.base);
    }
    return null;
  }

  private digest(rows: readonly RowState[]): string {
    const digest = new Digest();
    for (const row of rows) digest.add(row.model, row.id, canonicalRow(row.table.meta.fieldNames, row.base!, row.hidden));
    return digest.toString();
  }

  /** A request failed: send it again (with fresh digests). */
  retry(id: number) {
    const record = this.inFlight.get(id);
    if (!record) return;
    this.inFlight.delete(id);
    this.request(record.items, record.full);
  }

  /** Requests sent and not answered yet. */
  get requestsInFlight(): number {
    return this.inFlight.size;
  }

  /**
   * The answer to request `id`, read at `result.stamp`; the shell applies it once the stream reached that stamp (S22).
   * Answers read before the last token change or full revalidation, or under a plan this replica left, are asked again;
   * while a full revalidation is pending, other answers are asked again after it.
   */
  answer(id: number, result: RevalidateResult) {
    const record = this.inFlight.get(id);
    if (!record) return;
    this.inFlight.delete(id);
    if (result.plan) this.rememberPlan(result.plan);
    if (!record.full && this.awaitingFull) {
      this.deferred.push(record);
      return;
    }
    if (this.stale(result.stamp, result.planHash) || record.askedAt < this.requestGeneration) {
      if (record.full) this.requestFullRevalidation(true);
      else this.request(record.items, false);
      return;
    }
    const stamp = result.stamp;
    const returned = new Set<string>();
    const appeared: string[] = [];
    const rows: { model: string; id: string }[] = [];
    const keys: string[] = [];
    const requested = new Map<string, Set<string>>();
    for (const item of record.items) {
      if (!("ids" in item)) continue;
      const ids = requested.get(item.ids.model);
      if (ids) for (const id of item.ids.ids) ids.add(id);
      else requested.set(item.ids.model, new Set(item.ids.ids));
    }
    // The cascades' complete keys first: their rows in this answer belong on the device.
    for (const load of result.covered ?? []) if (this.tables[load.model] && this.isLazy(this.tables[load.model]!.meta)) this.cover(load.model, load.field, load.key, null);
    record.items.forEach((item, index) => {
      if ("key" in item) keys.push(coverageKey(item.key.model, item.key.field, item.key.key));
      const answer = result.items[index];
      if (!answer) return;
      if ("same" in answer) {
        for (const row of this.itemRows(item) ?? []) returned.add(rowKey(row.model, row.id));
        return;
      }
      this.takeAnswer(answer.actions, stamp, requested, returned, appeared, rows);
    });
    this.replaySince(stamp, result.tokens, keys, rows);
    for (const item of record.items) {
      if ("key" in item) {
        const table = this.tables[item.key.model];
        if (!table) continue;
        const index = item.key.field === null ? -1 : table.meta.fieldIndex[item.key.field];
        if (index === undefined) continue;
        for (const row of [...table.rows.values()]) {
          if (!row.base || returned.has(rowKey(table.name, row.id)) || (index !== -1 && row.base[index] !== item.key.key)) continue;
          this.removeHeld(table.name, row.id, stamp, false);
        }
      } else if ("ids" in item) {
        for (const id of item.ids.ids) if (!returned.has(rowKey(item.ids.model, id))) this.removeHeld(item.ids.model, id, stamp, true);
      }
    }
    this.checkSession(result.tokens, stamp);
    const { gained, lost } = this.adoptTokens(result.tokens, record.full && stamp >= this.cursor);
    if (record.full) {
      this.baseline = Math.max(this.baseline, stamp);
      this.requestGeneration++;
    }
    if (record.full && this.awaitingFull) {
      this.adoptPlan(result.planHash);
      if (stamp >= this.cursor && result.syncId !== this.syncId) this.moveTo(result.syncId);
    }
    // A full revalidation read everything held: rows it brought need no reads of their own, except above rows the
    // stream brought newer copies of (the answer didn't replace those, and they were evaluated against older parents).
    const above = record.full ? this.aboveNewer(stamp) : null;
    this.settleAccess({ appeared: above ? appeared.filter((key) => above.has(key)) : appeared, gained, lost, invalidated: new Set(), plan: false });
    if (record.full && this.awaitingFull) this.finishFull(stamp);
  }

  /** Held ancestors (through foreign keys) of held rows whose server copy is newer than `stamp`, as row keys. */
  private aboveNewer(stamp: number): Set<string> {
    const out = new Set<string>();
    const pending: RowState[] = [];
    for (const table of Object.values(this.tables)) for (const row of table.rows.values()) if (row.base && row.stamp > stamp) pending.push(row);
    while (pending.length) {
      const row = pending.pop()!;
      for (const relation of Object.values(row.table.meta.forward)) {
        const parentId = row.base![row.table.meta.fieldIndex[relation.fk]!];
        if (parentId == null) continue;
        const parent = this.tables[relation.target]?.rows.get(String(parentId));
        const key = rowKey(relation.target, String(parentId));
        if (!parent?.base || out.has(key)) continue;
        out.add(key);
        pending.push(parent);
      }
    }
    return out;
  }

  /** The full revalidation landed: deferred answers are asked again and the packets that waited apply. */
  private finishFull(stamp: number) {
    this.awaitingFull = false;
    this.baseline = Math.max(this.baseline, stamp);
    for (const record of this.deferred.splice(0)) this.request(record.items, false);
    for (const packet of this.queued.splice(0)) this.receive(packet);
  }

  /**
   * Applies an answer's rows. Lazy models keep only what is still held, covered or asked for by id, plus the parents
   * those rows need (the answer ships every readable ancestor); rows evicted since the request stay out.
   */
  private takeAnswer(actions: readonly SyncAction[], stamp: number, requested: ReadonlyMap<string, ReadonlySet<string>>, returned: Set<string>, appeared: string[], rows: { model: string; id: string }[]) {
    const upserts = actions.filter((action): action is Extract<SyncAction, { type: "upsert" }> => action.type === "upsert" && this.tables[action.model] !== undefined);
    const keep = (action: Extract<SyncAction, { type: "upsert" }>) => {
      const table = this.tables[action.model]!;
      return !this.isLazy(table.meta) || !!table.rows.get(action.id)?.base || requested.get(action.model)?.has(action.id) === true || this.wanted(table, action.row);
    };
    const byKey = new Map(upserts.map((action) => [rowKey(action.model, action.id), action]));
    const kept = upserts.filter(keep);
    const parents = new Set<string>();
    const pending = [...kept];
    while (pending.length) {
      const action = pending.pop()!;
      const meta = this.tables[action.model]!.meta;
      for (const relation of Object.values(meta.forward)) {
        const parentId = action.row[meta.fieldIndex[relation.fk]!];
        if (parentId == null) continue;
        const parentKey = rowKey(relation.target, String(parentId));
        if (parents.has(parentKey)) continue;
        parents.add(parentKey);
        const parent = byKey.get(parentKey);
        if (parent) pending.push(parent);
      }
    }
    const keptKeys = new Set(kept.map((action) => rowKey(action.model, action.id)));
    for (const action of upserts) {
      const key = rowKey(action.model, action.id);
      returned.add(key);
      if (!keptKeys.has(key) && !parents.has(key)) continue;
      if (this.applyUpsert(action, stamp, true, false)) appeared.push(key);
      rows.push({ model: action.model, id: action.id });
    }
  }

  /**
   * Lazy: an answer read behind the stream misses the changes its rows received in between (the stream filtered them
   * out, the replica had no interest yet). Asks for a replay from the answer's stamp for just those addresses (S5).
   */
  private replaySince(stamp: number, tokens: readonly string[], keys: readonly string[], rows: readonly { readonly model: string; readonly id: string }[]) {
    if (stamp >= this.cursor) return;
    const lazyRows = rows.filter((row) => this.isLazy(this.tables[row.model]!.meta));
    const lazyKeys = keys.filter((key) => {
      const load = this.covered.get(key);
      return load !== undefined && this.isLazy(this.tables[load.model]!.meta);
    });
    if (!lazyRows.length && !lazyKeys.length) return;
    const addresses = new Set<string>(lazyRows.map((row) => rowKey(row.model, row.id)));
    for (const key of lazyKeys) for (const address of this.keyAddresses(key)) addresses.add(address);
    const id = String(this.nextReplayId++);
    this.replays.set(id, { keys: lazyKeys, rows: lazyRows });
    for (const address of addresses) this.interestAdded.add(address);
    this.replaysOut.push({ id, addresses: [...addresses], sinceStamp: stamp, tokens: [...tokens] });
  }

  /** The answer to a replay: what its addresses received after the answer was read. */
  applyReplay(result: ReplayResult) {
    const record = this.replays.get(result.id);
    if (!record) return;
    this.replays.delete(result.id);
    const ids = new Map<string, string[]>();
    for (const row of record.rows) {
      const list = ids.get(row.model);
      if (list) list.push(row.id);
      else ids.set(row.model, [row.id]);
    }
    if (result.actions === null) {
      this.requestFullRevalidation(false);
      return;
    }
    const appeared: string[] = [];
    // Past the replica's position the stream delivers them (the addresses are in its interest now). Rows the replay
    // brings are the answer's too: a token change or a bulk invalidation in the replay covers them.
    for (const action of result.actions) {
      if ((action.type === "upsert" || action.type === "delete") && action.stamp > this.cursor) continue;
      if (action.type === "upsert") {
        const table = this.tables[action.model];
        if (!table || (!table.rows.get(action.id)?.base && !this.wanted(table, action.row))) continue;
        if (this.applyUpsert(action, action.stamp, false, false)) appeared.push(rowKey(action.model, action.id));
        const list = ids.get(action.model) ?? [];
        if (!list.includes(action.id)) ids.set(action.model, [...list, action.id]);
      } else if (action.type === "delete") this.applyServerDelete(action.model, action.id, action.stamp);
    }
    // The tokens changed since the answer was read (even lost and regained): what it covers may have been routed elsewhere meanwhile.
    if (result.actions.some((action) => action.type === "tokens")) this.sendRevalidation({ models: [], keys: record.keys, ids }, false);
    const invalidated = new Set(result.actions.flatMap((action) => (action.type === "invalidate" ? action.models : [])));
    if (invalidated.size) {
      this.sendRevalidation(
        {
          models: [],
          keys: record.keys.filter((key) => invalidated.has(this.covered.get(key)?.model ?? "")),
          ids: new Map([...ids].filter(([model]) => invalidated.has(model))),
        },
        false,
      );
    }
    this.settleAccess({ ...NO_EVENTS, appeared });
  }

  /** Lazy: an answer computed before the viewer gained a token misses what that token grants: its keys are read again. */
  /**
   * An answer that isn't stale names the viewer's tokens at its stamp: no tokens action came between its stamp and the
   * cursor (it would be stale), so a difference is the session's own (a claim it gained or lost, which the log doesn't
   * carry). Tokens it lacks are gone. Tokens it adds come with the stream instead, unless a full revalidation at the
   * cursor repositions it (`repositions`): rows only they grant would be held without the stream routing their
   * changes (a socket's session can lag the requests').
   */
  /**
   * An answer no newer than the stream, read after the tokens last changed in it, names the tokens the stream would
   * have given by then: other tokens mean the stream's session isn't the requests'.
   */
  private checkSession(tokens: readonly string[], stamp: number) {
    if (stamp > this.cursor || !this.onSessionDiverged) return;
    if (tokens.length === this.tokens.size && tokens.every((token) => this.tokens.has(token))) return;
    this.onSessionDiverged();
  }

  private adoptTokens(tokens: readonly string[], repositions: boolean): { gained: string[]; lost: string[] } {
    const next = new Set(tokens);
    const gained = repositions ? tokens.filter((token) => !this.tokens.has(token)) : [];
    const lost = [...this.tokens].filter((token) => !next.has(token));
    if (gained.length || lost.length) {
      this.tokens = repositions ? next : new Set([...this.tokens].filter((token) => next.has(token)));
      this.tokensChanged = true;
      this.persistMeta = true;
      this.tokensMoved(gained, lost);
    }
    return { gained, lost };
  }



  /** A coverage key's interest addresses: the key itself and, for a collection under a parent, the parent row. */
  private keyAddresses(coverageId: string): string[] {
    const load = this.covered.get(coverageId);
    if (!load) return [];
    if (load.field === null) return [coverageKey(load.model, null, null)];
    const out = [load.field === "id" ? rowKey(load.model, String(load.key)) : coverageId];
    const target = relationTarget(this.tables[load.model]!.meta, load.field);
    if (target) out.push(rowKey(target, String(load.key)));
    return out;
  }

  /**
   * The addresses the stream should send changes of (`Hello.interest`), or undefined when it should send everything
   * (no model is lazy): whole models as `model:*`, held and locally created rows of lazy models, coverage keys and
   * their parents.
   */
  interest(): string[] | undefined {
    const lazy = Object.values(this.tables).filter((table) => !table.meta.serverOnly && this.isLazy(table.meta));
    if (!lazy.length) return undefined;
    const out = new Set<string>(this.wholeModels().map((model) => coverageKey(model, null, null)));
    for (const table of lazy) for (const row of table.rows.keys()) out.add(rowKey(table.name, row));
    for (const key of this.covered.keys()) for (const address of this.keyAddresses(key)) out.add(address);
    return [...out];
  }

  private settle(transactionId: string, rejection: TransactionRejection | null) {
    const tx = this.unsettled().find((t) => t.id === transactionId);
    if (!tx) return;
    this.remove(tx);
    if (rejection) this.dropUndoFor(transactionId);
    this.settled.push({ transactionId: transactionId, rejection });
  }

  /**
   * Starts replacing the server's rows of a model (the server can't catch this replica up and may have been
   * restored from a backup): the first copy of each row the reload sees replaces the held one whatever their stamps,
   * the model's removals are forgotten, and `finishReload` drops the rows it didn't see.
   */
  startReload(model: string): number {
    const table = this.table(model);
    table.generation++;
    table.replacing = table.generation;
    this.tombstones.delete(model);
    for (const key of [...this.absent.keys()]) if (key.startsWith(`${model}:`)) this.absent.delete(key);
    this.accessAll();
    return table.generation;
  }

  finishReload(model: string, generation: number) {
    const table = this.table(model);
    if (table.generation !== generation) return;
    table.replacing = 0;
    for (const row of [...table.rows.values()]) {
      if (!row.base || row.seen === generation) continue;
      this.dropBase(row);
    }
  }

  /* --------------------------------------------------------------------------------------------
   * Persistence
   * ------------------------------------------------------------------------------------------ */

  /** Restores persisted state: rows, tokens, plan, sync id, then the outbox (re-expanded against the loaded rows). */
  load(state: {
    readonly rows: Readonly<Record<string, readonly WireRow[]>>;
    readonly tokens: readonly string[];
    readonly plan: AccessPlan | null;
    readonly syncId: string | null;
    readonly outbox: readonly WireTransaction[];
  }) {
    for (const table of Object.values(this.tables)) {
      const rows = state.rows[table.name];
      if (rows?.length) this.ingest(table.name, rows, { persist: false });
    }
    this.received.clear();
    for (const token of state.tokens) this.tokens.add(token);
    this.accessAll();
    if (state.plan) {
      this.knownPlans.set(state.plan.hash, state.plan);
      this.adoptPlan(state.plan.hash);
    }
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
      if (tx) tx.base = wire.baseSyncId ?? null;
    }
  }

  /**
   * Forgets everything (sign-out, or the server reports another viewer): rows, pending transactions (settled
   * as `AccessLost`), drafts, undo history, tokens, plan, sync id, tombstones, coverage and reads in flight. Emits
   * the removals.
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
    this.tokens = new Set();
    this.plan = null;
    this.planHash = null;
    this.syncId = null;
    this.tombstones.clear();
    this.absent.clear();
    this.received.clear();
    this.staged.clear();
    this.tokensChangedAt = 0;
    this.tokensChangePending = false;
    this.accessAll();
    this.evaluatedAt = 0;
    this.baseline = 0;
    this.awaitingFull = false;
    this.queued.length = 0;
    this.deferred.length = 0;
    this.previousPlans.clear();
    this.inFlight.clear();
    this.replays.clear();
    this.dropCoverage();
    this.loads.clear();
    this.rowHolders.clear();
    this.requests = [];
    this.interestAdded = new Set();
    this.replaysOut = [];
    this.persistRows.clear();
    this.persistDeleted = [];
    this.persistMeta = false;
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
  const out = { model: row.model, id: row.id, row: row.base, stamp: row.stamp };
  return row.hidden ? { ...out, hidden: row.hidden } : out;
}

/** A persisted row as a wire row (`[...fields, stamp, hidden?]`), for `ingest` and `load`. */
export function persistedWireRow(row: PersistRow): WireRow {
  return row.hidden ? [...row.row!, row.stamp, row.hidden] : [...row.row!, row.stamp];
}

export function coverageKey(model: string, field: string | null, key: unknown): string {
  return field === null ? `${model}:*` : `${model}.${field}=${String(key)}`;
}

/** The model a foreign key field points at, if it is one. */
function relationTarget(meta: ModelMeta, field: string): string | null {
  for (const relation of Object.values(meta.forward)) if (relation.fk === field) return relation.target;
  return null;
}

function relationTo(meta: ModelMeta, field: string, target: string): boolean {
  return relationTarget(meta, field) === target;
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

function conditionFields(condition: Cond, into: Set<string>) {
  if ("items" in condition) for (const item of condition.items) conditionFields(item, into);
  else into.add(condition.field);
}

function atomFields(atom: Atom, into: Set<string>) {
  switch (atom.type) {
    case "token":
    case "fkToken":
      into.add(atom.column);
      break;
    case "deny":
      if (atom.token.type === "token" || atom.token.type === "fkToken") into.add(atom.token.column);
      break;
    case "local":
      conditionFields(atom.condition, into);
      break;
    case "edge":
    case "parent":
      into.add(atom.column);
      break;
  }
}

const routingCache = new WeakMap<AccessPlan, Map<string, { routing: string[]; parentConditions: string[] }>>();

function planFields(plan: AccessPlan, model: string): { routing: string[]; parentConditions: string[] } {
  let byModel = routingCache.get(plan);
  if (!byModel) routingCache.set(plan, (byModel = new Map()));
  let fields = byModel.get(model);
  if (!fields) {
    const routing = new Set<string>();
    const access = plan.models[model];
    for (const term of [...(access?.read ?? []), ...Object.values(access?.fields ?? {}).flat()]) for (const atom of term.atoms) atomFields(atom, routing);
    const parentConditions = new Set<string>();
    for (const child of Object.values(plan.models)) {
      for (const term of [...child.read, ...Object.values(child.fields).flat()]) {
        for (const atom of term.atoms) if (atom.type === "parent" && atom.model === model) conditionFields(atom.condition, parentConditions);
      }
    }
    byModel.set(model, (fields = { routing: [...routing], parentConditions: [...parentConditions] }));
  }
  return fields;
}

/** Fields the model's own terms read (tokens, conditions, edge columns). */
function routingFields(plan: AccessPlan, model: string): readonly string[] {
  return planFields(plan, model).routing;
}

/** Fields of the model that children's parent conditions read: a change may let dependents in (S9). */
function parentConditionFields(plan: AccessPlan, model: string): readonly string[] {
  return planFields(plan, model).parentConditions;
}
