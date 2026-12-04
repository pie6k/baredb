import {
  COLUMNS,
  CLAIM,
  MODELS,
  ROUTING,
  effectiveTokens,
  emptyData,
  evaluate,
  holdsOwnFacts,
  readers,
  rowTokens,
  viewerTokens,
  type Data,
  type ModelName,
  type Plan,
  type Row,
  type Visibility,
} from "./model";
import type { Variant } from "./variants";

/**
 * The server side of the protocol in docs/sync-architecture.md, over an in-memory model of Postgres: transactions
 * with row locks and READ COMMITTED statements, statement triggers capturing old and new routing values, the
 * sequencer's drain (coalescing, per-action tokens, edge keys, viewer-token recomputes), the log, and the server's
 * per-recipient decisions on pull, loads and revalidation.
 */

export interface Routing {
  readonly id: string;
  readonly [column: string]: string | boolean | null;
}

interface QueueEntry {
  readonly id: number;
  readonly xid: number;
  committed: boolean;
  readonly model: ModelName;
  readonly rowId: string;
  readonly old: Routing | null;
  readonly next: Routing | null;
  /** A bulk statement's marker instead of a row (old ∪ new tokens; null: model-wide). */
  readonly bulk?: { readonly tokens: readonly string[] | null; readonly viewers: boolean };
}

export type Action =
  | {
      readonly type: "row";
      readonly model: ModelName;
      readonly id: string;
      readonly old: Routing | null;
      /** Every committed state before this action that merged changes passed through (old included). */
      readonly olds: readonly Routing[];
      readonly next: Routing | null;
      /** The row as the drain read it (null: gone). */
      readonly content: Row | null;
      /** Exactly who reads `content` at the drain (token alternatives), and who reads its restricted field. */
      readonly readers: readonly (readonly string[])[];
      readonly noteReaders: readonly (readonly string[])[];
      readonly tokens: readonly string[];
      readonly edgeKeys: readonly string[];
      readonly addresses: readonly string[];
    }
  | { readonly type: "tokens"; readonly viewer: string; readonly add: readonly string[]; readonly remove: readonly string[] }
  | { readonly type: "invalidate"; readonly models: readonly ModelName[]; readonly tokens: readonly string[] | null; readonly lazyOnly?: boolean }
  | { readonly type: "plan"; readonly version: number };

export interface LogEntry {
  readonly pos: number;
  readonly action: Action;
}

export type Message =
  | { readonly t: "upsert"; readonly model: ModelName; readonly id: string; readonly stamp: number; readonly row: Row }
  | { readonly t: "delete"; readonly model: ModelName; readonly id: string; readonly stamp: number }
  | { readonly t: "tokens"; readonly add: readonly string[]; readonly remove: readonly string[] }
  | { readonly t: "invalidate"; readonly models: readonly ModelName[] }
  | { readonly t: "plan"; readonly version: number };

export type PullResult = { readonly t: "revalidate" } | { readonly t: "ok"; readonly messages: readonly Message[]; readonly head: number };

export interface Session {
  readonly viewer: string;
  readonly staff: boolean;
}

export type LoadRequest =
  | { readonly t: "all" }
  /** What the token grants beyond `heldBefore`: rows (or the restricted field) unreadable with the tokens the client held and the viewer still has. */
  | { readonly t: "token"; readonly token: string; readonly heldBefore?: readonly string[] }
  | { readonly t: "subtree"; readonly model: ModelName; readonly id: string }
  | { readonly t: "key"; readonly model: ModelName; readonly field: string; readonly value: string }
  | { readonly t: "ids"; readonly model: ModelName; readonly ids: readonly string[] };

export interface LoadResult {
  readonly stamp: number;
  readonly rows: readonly { readonly model: ModelName; readonly row: Row }[];
  /** The model keys the answer is complete for (revalidation: rows the client holds there but the answer lacks are gone). */
  readonly tokens: ReadonlySet<string>;
  /** The access plan the answer was computed under. */
  readonly planVersion: number;
}

export class Violation extends Error {}

interface Txn {
  readonly xid: number;
  readonly overlay: Map<string, Row | null>;
  readonly locks: Set<string>;
  /** Parents of rows this transaction wrote (Postgres' KEY SHARE lock from a foreign-key check): block their deletion. */
  readonly keyShare: Set<string>;
  readonly entries: QueueEntry[];
}

const key = (model: ModelName, id: string) => `${model}:${id}`;

export class World {
  plan: Plan;
  readonly data: Data = emptyData();
  private version = 0;
  private readonly txns = new Map<number, Txn>();
  private nextXid = 1;
  private queue: QueueEntry[] = [];
  private nextQueueId = 1;
  readonly log: LogEntry[] = [];
  head = 0;
  /** Positions at or below this are pruned. */
  prunedThrough = 0;
  readonly tokens = new Map<string, Set<string>>();
  private readonly visibilityCache = new Map<string, Visibility>();
  /** Messages the server sent (stats). */
  messagesSent = 0;

  private readonly flags: ReadonlySet<string>;

  constructor(
    plan: Plan,
    readonly variant: Variant,
    readonly bulkRows: number,
  ) {
    this.plan = plan;
    this.flags = new Set(variant.split("+"));
  }

  flag(name: Exclude<Variant, "correct">): boolean {
    return this.flags.has(name);
  }

  /* ----------------------------------------------------------------------------------------------
   * Database
   * -------------------------------------------------------------------------------------------- */

  seed(model: ModelName, row: Row) {
    this.data[model].set(row.id, row);
    this.version++;
  }

  initTokens() {
    for (const user of this.data.user.keys()) this.tokens.set(user, viewerTokens(this.data, user));
  }

  begin(): number {
    const xid = this.nextXid++;
    this.txns.set(xid, { xid, overlay: new Map(), locks: new Set(), keyShare: new Set(), entries: [] });
    return xid;
  }

  activeTxns(): number[] {
    return [...this.txns.keys()];
  }

  private view(txn: Txn, model: ModelName, id: string): Row | undefined {
    const k = key(model, id);
    if (txn.overlay.has(k)) return txn.overlay.get(k) ?? undefined;
    return this.data[model].get(id);
  }

  private viewRows(txn: Txn, model: ModelName): Row[] {
    const out = new Map(this.data[model]);
    for (const [k, row] of txn.overlay) {
      if (!k.startsWith(`${model}:`)) continue;
      const id = k.slice(model.length + 1);
      if (row) out.set(id, row);
      else out.delete(id);
    }
    return [...out.values()];
  }

  private keySharedByOther(txn: Txn, k: string): boolean {
    for (const other of this.txns.values()) if (other !== txn && other.keyShare.has(k)) return true;
    return false;
  }

  private lockedByOther(txn: Txn, k: string): boolean {
    for (const other of this.txns.values()) if (other !== txn && other.locks.has(k)) return true;
    return false;
  }

  private routing(model: ModelName, row: Row | undefined | null): Routing | null {
    if (!row) return null;
    const out: Record<string, string | boolean | null> = { id: row.id };
    for (const column of ROUTING[model]) out[column] = row[column] ?? null;
    return out as Routing;
  }

  /**
   * Runs one statement in a transaction: `changes` are the rows it writes (null deletes), computed from the
   * transaction's view. Returns "blocked" when a row is locked by another transaction (the caller retries later),
   * "failed" when a foreign key is missing (the statement errors and changes nothing).
   */
  statement(xid: number, compute: (read: (model: ModelName, id: string) => Row | undefined, rows: (model: ModelName) => Row[]) => { model: ModelName; id: string; row: Row | null }[], options: { captured?: boolean; bulk?: boolean } = {}): "ok" | "blocked" | "failed" {
    const txn = this.txns.get(xid)!;
    const writes = compute((model, id) => this.view(txn, model, id), (model) => this.viewRows(txn, model));
    // Foreign-key cascades and set-null, transitively, in the same statement.
    const all = new Map<string, { model: ModelName; id: string; row: Row | null }>();
    const pending = [...writes];
    while (pending.length) {
      const write = pending.shift()!;
      const k = key(write.model, write.id);
      all.set(k, write);
      if (write.row !== null) continue;
      for (const child of MODELS) for (const column of COLUMNS[child]) {
        if (column.target !== write.model || !column.onDelete) continue;
        for (const row of this.viewRows(txn, child)) {
          if (row[column.name] !== write.id || all.has(key(child, row.id))) continue;
          pending.push({ model: child, id: row.id, row: column.onDelete === "cascade" ? null : { ...row, [column.name]: null } });
        }
      }
    }
    for (const [k, write] of all) {
      if (this.lockedByOther(txn, k)) return "blocked";
      if (write.row === null && this.keySharedByOther(txn, k)) return "blocked";
    }
    for (const write of all.values()) {
      if (!write.row) continue;
      for (const column of COLUMNS[write.model]) {
        if (column.kind !== "fk") continue;
        const parentId = write.row[column.name];
        if (parentId == null) continue;
        const parentKey = key(column.target!, String(parentId));
        if (this.lockedByOther(txn, parentKey)) return "blocked";
        const parent = all.get(parentKey)?.row ?? (all.has(parentKey) ? undefined : this.view(txn, column.target!, String(parentId)));
        if (!parent) return "failed";
      }
    }
    const captured = options.captured !== false;
    const effective: { model: ModelName; id: string; old: Row | undefined; row: Row | null }[] = [];
    for (const write of all.values()) {
      const old = this.view(txn, write.model, write.id);
      if (!old && !write.row) continue;
      if (old && write.row && sameRow(old, write.row)) continue;
      effective.push({ ...write, old });
    }
    for (const write of effective) {
      const k = key(write.model, write.id);
      txn.locks.add(k);
      txn.overlay.set(k, write.row);
      if (!write.row) continue;
      for (const column of COLUMNS[write.model]) if (column.kind === "fk" && write.row[column.name] != null) txn.keyShare.add(key(column.target!, String(write.row[column.name])));
    }
    if (!captured) return "ok";
    if (options.bulk && effective.length > this.bulkRows) {
      const byModel = new Map<ModelName, typeof effective>();
      for (const write of effective) byModel.set(write.model, [...(byModel.get(write.model) ?? []), write]);
      for (const [model, writes] of byModel) {
        const tokens = new Set<string>();
        for (const write of writes) for (const token of [...rowTokens(this.plan.rules[model], write.old ?? null), ...rowTokens(this.plan.rules[model], write.row)]) tokens.add(token);
        // Rows readable through edges have readers no token of their own names: the marker is model-wide.
        const throughEdges = !this.flag("bulkOwnTokensOnly") && this.plan.rules[model].some((term) => term.some((atom) => atom.t === "edge"));
        const entry: QueueEntry = { id: this.nextQueueId++, xid, committed: false, model, rowId: "*", old: null, next: null, bulk: { tokens: tokens.size > 6 || throughEdges ? null : [...tokens], viewers: model === "membership" || model === "share" || model === "user" } };
        txn.entries.push(entry);
        this.queue.push(entry);
      }
      return "ok";
    }
    for (const write of effective) {
      const entry: QueueEntry = { id: this.nextQueueId++, xid, committed: false, model: write.model, rowId: write.id, old: this.routing(write.model, write.old), next: this.routing(write.model, write.row) };
      txn.entries.push(entry);
      this.queue.push(entry);
    }
    return "ok";
  }

  /** `TRUNCATE`: every row of the model (and its cascade) goes; one model-wide marker. */
  truncate(xid: number, model: ModelName): "ok" | "blocked" | "failed" {
    const result = this.statement(xid, (_read, rows) => rows(model).map((row) => ({ model, id: row.id, row: null })), { captured: false });
    if (result !== "ok") return result;
    const txn = this.txns.get(xid)!;
    for (const affected of new Set([...txn.overlay.keys()].map((k) => k.split(":")[0] as ModelName))) {
      const entry: QueueEntry = { id: this.nextQueueId++, xid, committed: false, model: affected, rowId: "*", old: null, next: null, bulk: { tokens: null, viewers: affected === "membership" || affected === "share" } };
      txn.entries.push(entry);
      this.queue.push(entry);
    }
    return "ok";
  }

  commit(xid: number) {
    const txn = this.txns.get(xid)!;
    for (const [k, row] of txn.overlay) {
      const [model, id] = splitKey(k);
      if (row) this.data[model].set(id, row);
      else this.data[model].delete(id);
    }
    for (const entry of txn.entries) entry.committed = true;
    this.txns.delete(xid);
    this.version++;
    this.visibilityCache.clear();
  }

  rollback(xid: number) {
    const txn = this.txns.get(xid)!;
    const dropped = new Set(txn.entries);
    this.queue = this.queue.filter((entry) => !dropped.has(entry));
    this.txns.delete(xid);
  }

  queueDepth(): number {
    return this.queue.length;
  }

  committedQueue(): number {
    return this.queue.filter((entry) => entry.committed).length;
  }

  /* ----------------------------------------------------------------------------------------------
   * Drain
   * -------------------------------------------------------------------------------------------- */

  private append(action: Action) {
    this.log.push({ pos: ++this.head, action });
  }

  private signature(model: ModelName, routing: Routing | null): string {
    if (!routing) return "∅";
    return ROUTING[model].map((column) => String(routing[column])).join("\u0000");
  }

  /** Drains up to `batch` committed queue entries, in queue order, against one snapshot of the database. */
  drain(batch: number) {
    const taken: QueueEntry[] = [];
    for (const entry of this.queue) {
      if (taken.length >= batch) break;
      if (entry.committed) taken.push(entry);
    }
    if (!taken.length) return;
    const takenSet = new Set(taken);
    this.queue = this.queue.filter((entry) => !takenSet.has(entry));

    interface Change {
      model: ModelName;
      id: string;
      old: Routing | null;
      oldExtra: Routing[];
      next: Routing | null;
      xid: number;
    }
    const changes: (Change | QueueEntry)[] = [];
    const open = new Map<string, Change>();
    for (const entry of taken) {
      if (entry.bulk) {
        changes.push(entry);
        continue;
      }
      const k = key(entry.model, entry.rowId);
      const previous = open.get(k);
      const sameTxn = previous && previous.xid === entry.xid;
      const quiet =
        previous &&
        this.signature(entry.model, entry.old) === this.signature(entry.model, entry.next) &&
        this.signature(entry.model, previous.next) === this.signature(entry.model, entry.next);
      if (previous && (sameTxn || quiet || this.flag("mergeAcrossTokens"))) {
        // States inside one transaction were never committed: only states other transactions saw widen recipients.
        if (!sameTxn && !this.flag("firstOldOnly") && entry.old) previous.oldExtra.push(entry.old);
        previous.next = entry.next;
        previous.xid = entry.xid;
        continue;
      }
      const change: Change = { model: entry.model, id: entry.rowId, old: entry.old, oldExtra: [], next: entry.next, xid: entry.xid };
      open.set(k, change);
      changes.push(change);
    }

    const edgeData = this.flag("edgeKeysFromCurrent") ? null : this.asBefore(changes);
    const recompute = new Set<string>();
    let allViewers = false;
    for (const change of changes) {
      if ("bulk" in change && change.bulk) {
        const models = [change.model, ...descendants(change.model)];
        this.append({ type: "invalidate", models, tokens: change.bulk.tokens });
        if (change.bulk.viewers) allViewers = true;
        continue;
      }
      const c = change as Change;
      const current = this.data[c.model].get(c.id) ?? null;
      const next = this.flag("newFromCurrent") ? (current ? this.routing(c.model, current) : null) : c.next;
      // The row as of this action: latest content, this action's routing values (a client must see every routing
      // state a row passed through, or it misses a parent leaving and coming back).
      const content = current && next && !this.flag("currentRouting") ? ({ ...current, ...next } as Row) : current;
      const formula = this.plan.rules[c.model];
      const tokens = new Set<string>([...rowTokens(formula, c.old), ...c.oldExtra.flatMap((old) => rowTokens(formula, old)), ...rowTokens(formula, next), ...rowTokens(this.plan.noteRule, c.model === "issue" ? next : null)]);
      const edgeKeys = new Set<string>();
      const addresses = new Set<string>([`${c.model}:${c.id}`]);
      for (const routing of [c.old, ...c.oldExtra, next]) {
        if (!routing) continue;
        for (const column of COLUMNS[c.model]) {
          if (column.kind !== "fk" && column.kind !== "user") continue;
          const value = routing[column.name];
          if (value == null) continue;
          addresses.add(`${c.model}.${column.name}=${value}`);
          if (column.kind !== "fk") continue;
          addresses.add(`${column.target}:${value}`);
          for (const data of edgeData ? [this.data, edgeData] : [this.data]) {
            const parent = data[column.target!].get(String(value));
            if (parent) for (const token of effectiveTokens(this.plan, data, column.target!, parent)) edgeKeys.add(token);
          }
        }
      }
      // Merged old values: deliver as if the oldest, but every old token set is a recipient (union).
      const old = c.oldExtra.length ? mergeOld(c.old, c.oldExtra) : c.old;
      const olds = this.flag("firstOldOnly") ? (c.old ? [c.old] : []) : [c.old, ...c.oldExtra].filter((routing): routing is Routing => routing !== null);
      const rowReaders = content ? readers(formula, this.plan, this.data, content) : [];
      const noteReaders = content && c.model === "issue" ? readers(this.plan.noteRule, this.plan, this.data, content) : [];
      this.append({ type: "row", model: c.model, id: c.id, old, olds, next, content, readers: rowReaders, noteReaders, tokens: [...tokens], edgeKeys: [...edgeKeys], addresses: [...addresses] });
      // An access change of a row with edge children: lazy clients revalidate covered keys of the models below it,
      // whose rows may have become visible or hidden through this row without changing themselves.
      const below = descendants(c.model);
      if (below.length && !this.flag("noLazyAccessInvalidation") && olds.length && next !== null && this.signature(c.model, c.old) !== this.signature(c.model, next)) {
        this.append({ type: "invalidate", models: below, tokens: [...tokens, ...edgeKeys], lazyOnly: true });
      }
      if (c.model === "membership" || c.model === "share") {
        for (const routing of [c.old, ...c.oldExtra, next]) if (routing?.userId) recompute.add(String(routing.userId));
      }
      if (c.model === "user") recompute.add(c.id);
    }
    if (allViewers) for (const user of this.data.user.keys()) recompute.add(user);
    for (const viewer of [...recompute].sort()) this.recomputeViewer(viewer);
  }

  /** Recomputes a viewer's tokens from current data and logs the delta (serialized: the sequencer is single). */
  recomputeViewer(viewer: string) {
    const stored = this.tokens.get(viewer) ?? new Set<string>();
    const fresh = viewerTokens(this.data, viewer);
    const add = [...fresh].filter((token) => !stored.has(token));
    const remove = [...stored].filter((token) => !fresh.has(token));
    if (!add.length && !remove.length) return;
    this.tokens.set(viewer, fresh);
    this.append({ type: "tokens", viewer, add, remove });
  }

  changePlan(plan: Plan) {
    this.plan = plan;
    this.visibilityCache.clear();
    this.append({ type: "plan", version: plan.version });
  }

  prune(through: number) {
    this.prunedThrough = Math.max(this.prunedThrough, Math.min(through, this.head));
  }

  /**
   * The data as committed changes not logged yet (this batch's, and those still queued) found it: their rows put back
   * as their oldest old routing values (a deleted row too). Edge keys read parents in it as well as now, so a child's
   * action reaches whoever read it through its parent's state before a change of the parent logged after it.
   */
  private asBefore(changes: readonly unknown[]): Data | null {
    let out: Data | null = null;
    const pending = [
      ...(changes as { model?: ModelName; id?: string; old?: Routing | null; bulk?: unknown }[]).map((change) => ({ model: change.model, id: change.id, old: change.old, bulk: change.bulk })),
      ...this.queue.filter((entry) => entry.committed).map((entry) => ({ model: entry.model, id: entry.rowId, old: entry.old, bulk: entry.bulk })),
    ];
    const seen = new Set<string>();
    for (const change of pending) {
      if (change.bulk || !change.model || !change.old) continue;
      const k = key(change.model, change.id!);
      if (seen.has(k)) continue;
      seen.add(k);
      out ??= Object.fromEntries(MODELS.map((model) => [model, new Map(this.data[model])])) as unknown as Data;
      const current = this.data[change.model].get(change.id!);
      out[change.model].set(change.id!, { ...(current ?? {}), ...change.old } as Row);
    }
    return out;
  }

  /* ----------------------------------------------------------------------------------------------
   * Server reads
   * -------------------------------------------------------------------------------------------- */

  sessionTokens(session: Session): Set<string> {
    const out = new Set(this.tokens.get(session.viewer) ?? []);
    if (session.staff) out.add(CLAIM);
    return out;
  }

  visibility(tokens: ReadonlySet<string>): Visibility {
    const cacheKey = [...tokens].sort().join(",");
    let cached = this.visibilityCache.get(cacheKey);
    if (!cached) this.visibilityCache.set(cacheKey, (cached = evaluate(this.plan, this.data, tokens)));
    return cached;
  }

  /** The row as this viewer reads it: the restricted field stripped when not readable. */
  private project(model: ModelName, row: Row, visibility: Visibility): Row {
    if (model !== "issue" || visibility.notes.has(row.id)) return row;
    return { ...row, note: null };
  }

  /**
   * The log after `cursor` as this client receives it. `knownTokens` are the client's tokens (its view as of the
   * cursor); `interest` is a lazy client's addresses (null: every relevant action).
   */
  pull(session: Session, cursor: number, knownTokens: ReadonlySet<string>, interest: ReadonlySet<string> | null, planVersion: number): PullResult {
    if (cursor < this.prunedThrough) return { t: "revalidate" };
    const messages: Message[] = [];
    const walk = new Set(knownTokens);
    // A lazy client holds what this response upserts: later actions of those rows in the same response reach it too.
    const growing = interest && !this.flag("staticInterest") ? new Set(interest) : null;
    const wants: ReadonlySet<string> | null = growing ?? interest;
    const now = this.sessionTokens(session);
    const visibleNow = this.visibility(now);
    let plan = planVersion;
    for (let index = cursor; index < this.log.length; index++) {
      const { pos, action } = this.log[index]!;
      if (action.type === "plan") {
        messages.push({ t: "plan", version: action.version });
        plan = action.version;
        continue;
      }
      if (plan !== this.plan.version) continue; // the client revalidates on the plan message; older actions don't apply
      if (action.type === "tokens") {
        if (action.viewer !== session.viewer) continue;
        for (const token of action.add) walk.add(token);
        for (const token of action.remove) walk.delete(token);
        messages.push({ t: "tokens", add: action.add, remove: action.remove });
        continue;
      }
      if (action.type === "invalidate") {
        if (action.lazyOnly && !interest) continue;
        if (action.tokens === null || action.tokens.some((token) => walk.has(token))) messages.push({ t: "invalidate", models: action.models });
        continue;
      }
      if (!action.tokens.some((token) => walk.has(token)) && !action.edgeKeys.some((token) => walk.has(token))) continue;
      if (wants && !action.addresses.some((address) => wants.has(address))) continue;
      const message = this.decide(action, walk, now, visibleNow, pos);
      if (message) messages.push(message);
      if (message?.t === "upsert" && growing) growing.add(`${message.model}:${message.id}`);
    }
    // Then the session's own tokens (claims changed between sessions) as one delta, as the server's catch-up sends it.
    if (plan === this.plan.version && !this.flag("noSessionDelta")) {
      const add = [...now].filter((token) => !walk.has(token));
      const remove = [...walk].filter((token) => !now.has(token));
      if (add.length || remove.length) messages.push({ t: "tokens", add, remove });
    }
    this.messagesSent += messages.length;
    return { t: "ok", messages, head: this.head };
  }

  /**
   * §5.4: an upsert when the row's own facts hold under the action's new state and the recipient (with its tokens as of
   * this log position) is among the action's exact readers; a delete only to plausible old holders.
   */
  private decide(action: Extract<Action, { type: "row" }>, walk: ReadonlySet<string>, now: ReadonlySet<string>, visibleNow: Visibility, pos: number): Message | null {
    const formula = this.plan.rules[action.model];
    const holds = (alternatives: readonly (readonly string[])[], tokens: ReadonlySet<string>) => alternatives.some((alternative) => alternative.every((token) => tokens.has(token)));
    const vNew = !!action.next && !!action.content && (this.flag("sendTimeOnly") || holdsOwnFacts(formula, action.next as Row, walk));
    const visible = this.flag("sendTimeVisibility") ? !!this.data[action.model].get(action.id) && visibleNow.rows[action.model].has(action.id) : holds(action.readers, walk);
    if (action.content && vNew && visible) {
      const noteVisible = this.flag("sendTimeVisibility") ? visibleNow.notes.has(action.id) : holds(action.noteReaders, walk);
      const row = action.model === "issue" && !noteVisible ? { ...action.content, note: null } : action.content;
      void now;
      return { t: "upsert", model: action.model, id: action.id, stamp: pos, row };
    }
    const vOld = action.olds.some((old) => holdsOwnFacts(formula, old as Row, walk));
    if (vOld || (!action.content && vNew)) return { t: "delete", model: action.model, id: action.id, stamp: pos };
    return null;
  }

  /** A load or revalidation answer, as of the current snapshot, with required edge parents. */
  load(session: Session, request: LoadRequest): LoadResult {
    const tokens = this.sessionTokens(session);
    const visibility = this.visibility(tokens);
    const out = new Map<string, { model: ModelName; row: Row }>();
    const add = (model: ModelName, row: Row) => {
      if (!visibility.rows[model].has(row.id)) return;
      const k = key(model, row.id);
      if (out.has(k)) return;
      out.set(k, { model, row: this.project(model, row, visibility) });
      // Required edge parents (E1): every visible parent an edge of this row points at.
      for (const column of COLUMNS[model]) {
        if (column.kind !== "fk" || row[column.name] == null) continue;
        const parent = this.data[column.target!].get(String(row[column.name]));
        if (parent) add(column.target!, parent);
      }
    };
    switch (request.t) {
      case "all":
        for (const model of MODELS) for (const row of this.data[model].values()) add(model, row);
        break;
      case "token": {
        const held = new Set(request.heldBefore ?? []);
        const before = this.visibility(new Set(request.heldBefore && !this.flag("tokensFromServerOnly") ? [...tokens].filter((token) => token !== request.token && held.has(token)) : [...tokens].filter((token) => token !== request.token)));
        const granted = (model: ModelName, row: Row) => !before.rows[model].has(row.id) || (model === "issue" && visibility.notes.has(row.id) && !before.notes.has(row.id));
        // Rows (or the note) readable now and not without the gained tokens: those reach a held row through them.
        for (const model of MODELS) for (const row of this.data[model].values()) if (granted(model, row) && (visibility.rows[model].has(row.id))) add(model, row);
        break;
      }
      case "subtree": {
        const roots = new Set([key(request.model, request.id)]);
        let grew = true;
        while (grew) {
          grew = false;
          for (const model of MODELS) for (const row of this.data[model].values()) {
            if (roots.has(key(model, row.id))) continue;
            for (const column of COLUMNS[model]) {
              if (column.kind === "fk" && row[column.name] != null && roots.has(key(column.target!, String(row[column.name])))) {
                roots.add(key(model, row.id));
                grew = true;
                break;
              }
            }
          }
        }
        for (const k of roots) {
          const [model, id] = splitKey(k);
          const row = this.data[model].get(id);
          if (row) add(model, row);
        }
        break;
      }
      case "key":
        for (const row of this.data[request.model].values()) if (String(row[request.field]) === request.value) add(request.model, row);
        break;
      case "ids":
        for (const id of request.ids) {
          const row = this.data[request.model].get(id);
          if (row) add(request.model, row);
        }
        break;
    }
    return { stamp: this.head, rows: [...out.values()], tokens, planVersion: this.plan.version };
  }
}

function mergeOld(first: Routing | null, _extra: readonly Routing[]): Routing | null {
  // The first old value decides "plausibly visible"; extra old values only widen recipients (their tokens are in the
  // action's token list). A row that didn't exist before the merged changes has no old state.
  return first;
}

function sameRow(a: Row, b: Row): boolean {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  for (const k of keys) if (a[k] !== b[k]) return false;
  return true;
}

export function splitKey(k: string): [ModelName, string] {
  const index = k.indexOf(":");
  return [k.slice(0, index) as ModelName, k.slice(index + 1)];
}

/** Models reachable from `model` through foreign keys (children, grandchildren; itself when it refers to itself). */
export function descendants(model: ModelName): ModelName[] {
  const out: ModelName[] = [];
  const pending = [model];
  while (pending.length) {
    const current = pending.shift()!;
    for (const child of MODELS) {
      if (out.includes(child)) continue;
      if (COLUMNS[child].some((column) => column.kind === "fk" && column.target === current)) {
        out.push(child);
        pending.push(child);
      }
    }
  }
  return out;
}
