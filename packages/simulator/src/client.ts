import { COLUMNS, MODELS, emptyData, evaluate, type Data, type ModelName, type Plan, type Row } from "./model";
import type { Variant } from "./variants";
import { splitKey, type LoadRequest, type LoadResult, type Session, type World } from "./world";

/**
 * A client replica as docs/sync-architecture.md specifies it (§5.5–§5.8): rows with stamps and tombstones, the
 * viewer's tokens, least-fixpoint evaluation of the access plan over its own copy (removing what fails, staging rows
 * whose parent isn't on the device), grant-triggered loads, digest revalidation (modelled as exact set comparison),
 * and, for lazy clients, coverage keys and interest addresses.
 */

type Pending =
  | { readonly kind: "load"; readonly request: LoadRequest; readonly result: LoadResult; readonly key?: string; readonly asked: number }
  | { readonly kind: "revalidate"; readonly scope: Scope; readonly result: LoadResult; readonly keyResults: Map<string, LoadResult>; readonly full: boolean; readonly asked: number };

interface Scope {
  /** Models whose held rows the answer is complete for ("all" clients). */
  readonly models: readonly ModelName[];
  /** Lazy: keys re-run, and held ids re-read. */
  readonly keys: readonly string[];
  readonly ids: ReadonlyMap<ModelName, readonly string[]>;
}

const k = (model: ModelName, id: string) => `${model}:${id}`;

export class Client {
  readonly data: Data = emptyData();
  readonly stamps = new Map<string, number>();
  readonly tombs = new Map<string, number>();
  tokens = new Set<string>();
  cursor = 0;
  planVersion: number;
  connected = false;
  bootstrapped = false;
  /** Lazy coverage keys: `model|field|value`. */
  readonly keys = new Set<string>();
  readonly inbox: Pending[] = [];
  /** Parents a load answered as missing or hidden, at the answer's stamp. */
  private readonly absent = new Map<string, number>();
  private awaitingFull = false;
  /** Loads that arrived while a full revalidation was pending: re-requested once it lands. */
  private readonly deferred: Extract<Pending, { kind: "load" }>[] = [];
  private readonly deferredScopes: Scope[] = [];
  /** Rows applied since the last evaluation: only these may be staged (kept while a missing parent is fetched). */
  private readonly received = new Set<string>();
  /** Staged rows and the parents they wait for. */
  private readonly staged = new Map<string, Set<string>>();
  /** The stream position by which the client last saw its tokens change (answers read before it are stale). */
  private tokensChangedAt = 0;
  /** A token change waiting for its position (variant `tokensPositionedByNewHead`): every answer is stale until then. */
  private tokensPending = false;
  /** The stream position evaluation removals are tombstoned at (the head of the pull being applied). */
  private evaluatedAt = 0;
  /** Stamp of the last full revalidation: everything older is outdated as a whole. */
  private baseline = 0;
  /** Requests are numbered; answers to requests sent before the last applied full revalidation are asked again. */
  private asked = 0;
  private fullAsked = 0;
  /**
   * Requests numbered below this were sent before the tokens last changed: their answers are asked again. A session's
   * change (a claim) happens at a position without a log entry, so stamps can't order answers around it; requests can.
   */
  private tokensAsked = 0;
  onLog: ((line: string) => void) | null = null;

  /**
   * The session the client's stream (pulls) is served under: it follows `session` (its requests') only when the
   * server checks it again, as a socket's session lags a cookie that changed.
   */
  streamSession: Session;

  constructor(
    readonly name: string,
    /** The session its requests (loads, revalidations, replays) are answered under, resolved on every request. */
    public session: Session,
    readonly mode: "all" | "lazy",
    private readonly world: World,
    readonly variant: Variant,
  ) {
    this.streamSession = session;
    this.planVersion = world.plan.version;
    this.flags = new Set(variant.split("+"));
  }

  private readonly flags: ReadonlySet<string>;

  private flag(name: string): boolean {
    return this.flags.has(name);
  }

  get plan(): Plan {
    return this.world.plan;
  }

  /* ----------------------------------------------------------------------------------------------
   * Connection
   * -------------------------------------------------------------------------------------------- */

  bootstrap() {
    this.connected = true;
    if (this.bootstrapped) return;
    this.bootstrapped = true;
    this.planVersion = this.world.plan.version;
    const result = this.world.load(this.session, this.mode === "all" ? { t: "all" } : { t: "ids", model: "user", ids: [] });
    this.tokens = new Set(result.tokens);
    this.cursor = result.stamp;
    this.applyRows(result, true);
    this.settle({ appeared: [], gained: [], invalidated: [], plan: false });
  }

  disconnect() {
    this.connected = false;
  }

  /** One pull: the log after the cursor, applied, then the follow-up requests it calls for. */
  pull(): boolean {
    if (!this.connected || !this.bootstrapped || this.awaitingFull) return false;
    const result = this.world.pull(this.streamSession, this.cursor, this.tokens, this.mode === "lazy" ? this.interest() : null, this.planVersion);
    if (result.t === "revalidate") {
      this.requestFullRevalidation();
      return true;
    }
    const changed = result.messages.length > 0 || result.head !== this.cursor;
    this.evaluatedAt = this.cursor;
    this.onLog?.(`${this.name} pull ${this.cursor}→${result.head}: ${result.messages.map((m) => (m.t === "upsert" ? `+${m.model}:${m.id}@${m.stamp}${JSON.stringify(m.row)}` : m.t === "delete" ? `-${m.model}:${m.id}@${m.stamp}` : JSON.stringify(m))).join(" ")}`);
    const appeared: string[] = [];
    const gained: string[] = [];
    const invalidated: ModelName[] = [];
    let plan = false;
    for (const message of result.messages) {
      if (message.t === "upsert" || message.t === "delete") this.evaluatedAt = message.stamp;
      switch (message.t) {
        case "upsert":
          if (this.applyRow(message.model, message.row, message.stamp, false, true)) appeared.push(k(message.model, message.id));
          break;
        case "delete":
          this.applyDelete(message.model, message.id, message.stamp);
          // A removed parent cascades now, before later messages could make its dependents look supported again.
          if (!this.flag("batchTokenLoss") && this.hasDependents(message.model, message.id)) this.removeUnreadable();
          break;
        case "tokens":
          for (const token of message.add) {
            if (!this.tokens.has(token)) gained.push(token);
            this.tokens.add(token);
          }
          for (const token of message.remove) this.tokens.delete(token);
          // Losing a token removes what depended on it now, before later messages: if the token comes back in the
          // same batch, actions routed while it was gone never reached this client.
          if (message.remove.length && !this.flag("batchTokenLoss")) this.removeUnreadable();
          break;
        case "invalidate":
          invalidated.push(...message.models);
          break;
        case "plan":
          this.planVersion = message.version;
          plan = true;
          break;
      }
    }
    if (result.messages.some((message) => message.t === "tokens")) {
      if (this.flag("tokensPositionedByNewHead") && result.head === this.cursor) this.tokensPending = true;
      else this.tokensChangedAt = result.head;
      this.tokensAsked = this.asked + 1;
    } else if (this.tokensPending && result.head !== this.cursor) {
      this.tokensPending = false;
      this.tokensChangedAt = result.head;
    }
    this.cursor = result.head;
    this.evaluatedAt = result.head;
    this.settle({ appeared, gained, invalidated, plan });
    return changed;
  }

  /** Applies one queued answer (loads and revalidations travel separately from the stream). */
  processInbox(): boolean {
    // An answer read ahead of the stream waits until the stream reaches its stamp: applied earlier, it would hide
    // the transitions the stream still has to deliver (a parent leaving, a condition changing).
    const index = this.flag("answersAheadOfStream") ? 0 : this.inbox.findIndex((pending) => pending.result.stamp <= this.cursor || (pending.kind === "revalidate" && pending.full && this.awaitingFull));
    if (index === -1) return false;
    const [pending] = this.inbox.splice(index, 1);
    if (!pending) return false;
    this.onLog?.(`${this.name} answer ${pending.kind} ${pending.kind === "load" ? JSON.stringify(pending.request) : JSON.stringify(pending.scope.keys)} @${pending.result.stamp}: ${[pending.result, ...(pending.kind === "revalidate" ? pending.keyResults.values() : [])].flatMap((r) => r.rows.map((x) => `${x.model}:${x.row.id}`)).join(" ")}`);
    if (pending.kind === "load") {
      // Read before the full revalidation's answer, at a stamp it can share: it may hold older data than that answer.
      if ((this.tokensPending || pending.result.stamp < this.tokensChangedAt || pending.result.stamp < this.baseline || pending.asked < this.fullAsked || this.askedBeforeTokens(pending.asked)) && !this.flag("applyPreTokenAnswers")) {
        // Read before the viewer's tokens last changed: rows it holds may have left (or entered) reach since, without
        // actions this client could receive. Ask again.
        this.request(pending.request, pending.key);
        return true;
      }
      if (pending.result.planVersion < this.planVersion || this.awaitingFull) {
        // Computed under an older access plan, or racing the full revalidation a new plan triggers: ask again.
        if (!this.flag("applyStalePlanAnswers")) {
          this.inbox.push({ ...pending, result: this.world.load(this.session, pending.request), asked: ++this.asked });
          if (!this.awaitingFull) return true;
          this.inbox.pop();
          this.deferred.push(pending);
          return true;
        }
      }
      if (pending.key) this.keys.add(pending.key);
      const appeared = this.applyRows(pending.result, true);
      appeared.push(...this.replaySince(pending.result, pending.key ? [pending.key] : []));
      if (pending.key && this.flag("tokensOnlyAtCursor")) this.refreshIfTokensGrew(pending.result, [pending.key]);
      // As a revalidation's: tokens a load that isn't stale lacks are gone.
      if (!this.flag("tokensOnlyAtCursor")) this.dropTokensNotIn(pending.result.tokens);
      const gained: string[] = [];
      const request = pending.request;
      if (request.t === "ids") {
        for (const id of request.ids) {
          if (!pending.result.rows.some((row) => row.model === request.model && row.row.id === id)) this.absent.set(k(request.model, id), pending.result.stamp);
        }
      }
      this.settle({ appeared, gained, invalidated: [], plan: false });
      return true;
    }
    this.applyRevalidation(pending);
    return true;
  }

  idle(): boolean {
    return this.inbox.length === 0 && !this.awaitingFull && this.deferred.length === 0 && this.deferredScopes.length === 0;
  }

  /* ----------------------------------------------------------------------------------------------
   * Applying rows
   * -------------------------------------------------------------------------------------------- */

  /** Returns true when the row newly appeared on the device. */
  private applyRow(model: ModelName, row: Row, stamp: number, authoritative: boolean, fromStream: boolean): boolean {
    const key = k(model, row.id);
    const tomb = this.tombs.get(key);
    // An answer read at the same position as a removal agrees with it (a revalidation dropping the row from one
    // key while another key returns it), so only a strictly newer removal wins against an answer.
    if (!this.flag("noTombstones") && tomb !== undefined && (tomb > stamp || (tomb === stamp && !authoritative))) return false;
    const held = this.stamps.get(key);
    if (held !== undefined && (held > stamp || (held === stamp && !authoritative))) return false;
    if (fromStream && this.mode === "lazy" && held === undefined && !this.wanted(model, row)) return false;
    const previous = this.data[model].get(row.id);
    this.data[model].set(row.id, row);
    this.stamps.set(key, stamp);
    this.absent.delete(key);
    this.received.add(key);
    if (!previous) return true;
    return this.routingChanged(model, previous, row) || this.conditionColumnsChanged(model, previous, row);
  }

  /**
   * A held row's routing columns changed: it may have left this client's reach and come back between two states the
   * client saw (or within one batch), while its children's changes were routed under the state in between. Its held
   * subtree is revalidated, like a parent that appears.
   */
  private routingChanged(model: ModelName, previous: Row, next: Row): boolean {
    if (this.flag("noRoutingRefresh")) return false;
    return COLUMNS[model].some((column) => column.kind !== "text" && previous[column.name] !== next[column.name]);
  }

  private applyDelete(model: ModelName, id: string, stamp: number) {
    const key = k(model, id);
    const held = this.stamps.get(key);
    if (held !== undefined && held > stamp) return;
    this.data[model].delete(id);
    this.stamps.delete(key);
    this.tombs.set(key, Math.max(stamp, this.tombs.get(key) ?? 0));
  }

  private applyRows(result: LoadResult, authoritative: boolean): string[] {
    const appeared: string[] = [];
    for (const { model, row } of result.rows) if (this.applyRow(model, row, result.stamp, authoritative, false)) appeared.push(k(model, row.id));
    return appeared;
  }

  /** A held parent changed a column some child's `parentCondition` reads: dependents may gain access. */
  private conditionColumnsChanged(model: ModelName, previous: Row, next: Row): boolean {
    if (this.flag("noConditionRefresh")) return false;
    for (const child of MODELS) for (const term of [...this.plan.rules[child], ...(child === "issue" ? this.plan.noteRule : [])]) {
      for (const atom of term) if (atom.t === "parentCondition" && atom.target === model && previous[atom.field] !== next[atom.field]) return true;
    }
    return false;
  }

  /** Lazy: whether an unrequested pushed row belongs on the device (it matches a coverage key). */
  private wanted(model: ModelName, row: Row): boolean {
    for (const key of this.keys) {
      const [keyModel, field, value] = key.split("|") as [ModelName, string, string];
      if (keyModel === model && String(row[field]) === value) return true;
      // The parent of a covered collection: its visibility decides its children's.
      if (!this.flag("noKeyParentInterest") && value === row.id && COLUMNS[keyModel].some((column) => column.name === field && column.target === model)) return true;
    }
    return false;
  }

  interest(): Set<string> {
    const out = new Set<string>();
    for (const model of MODELS) for (const id of this.data[model].keys()) out.add(k(model, id));
    for (const key of this.keys) for (const address of this.keyAddresses(key)) out.add(address);
    return out;
  }

  /** A coverage key's interest addresses: the key itself and, for a collection, its parent row. */
  private keyAddresses(key: string): string[] {
    const [model, field, value] = key.split("|") as [ModelName, string, string];
    const out = [field === "id" ? `${model}:${value}` : `${model}.${field}=${value}`];
    const target = COLUMNS[model].find((column) => column.name === field)?.target;
    if (target && !this.flag("noKeyParentInterest")) out.push(`${target}:${value}`);
    return out;
  }

  /* ----------------------------------------------------------------------------------------------
   * Evaluation and follow-ups
   * -------------------------------------------------------------------------------------------- */

  /**
   * Evaluates the plan over the replica. A parent missing from the device passes only for staged rows (just
   * received; their parent is being fetched); for rows already held it fails (it was removed or never readable).
   */
  private evaluateReplica() {
    const view = this.absent.size || this.tombs.size ? this.withoutAbsent() : this.data;
    const visibility = evaluate(this.plan, view, this.tokens, { absentParentPasses: true, greatestFixpoint: this.flag("greatestFixpoint") });
    this.received.clear();
    return visibility;
  }

  /** The removal half of `settle`: rows and fields the plan no longer grants are dropped (cascading). */
  private removeUnreadable() {
    const visibility = this.evaluateReplica();
    this.stage(visibility);
    for (const model of MODELS) for (const id of [...this.data[model].keys()]) {
      if (visibility.rows[model].has(id)) continue;
      this.dropUnreadable(model, id);
    }
    for (const [id, row] of this.data.issue) if (row.note !== null && !visibility.notes.has(id)) this.data.issue.set(id, { ...row, note: null });
  }

  /**
   * A row evaluation removed: unreadable as of the stream position just applied, so an answer read before that
   * position can't bring it back (it may have been routed elsewhere since); later answers and actions can.
   */
  private dropUnreadable(model: ModelName, id: string) {
    const key = k(model, id);
    this.data[model].delete(id);
    this.stamps.delete(key);
    if (!this.flag("noEvaluationTombstones")) this.tombs.set(key, Math.max(this.evaluatedAt, this.cursor, this.tombs.get(key) ?? 0));
  }

  /**
   * Staged rows: held only through a parent that isn't on the device (never shipped: not removed, not known hidden).
   * While that support was uncertain the row's own changes may have been routed elsewhere, so the row itself is
   * re-read by id (the answer brings its parents); the answer decides.
   */
  private stage(visibility: ReturnType<typeof evaluate>) {
    for (const key of [...this.staged.keys()]) if (!visibility.pending.has(key)) this.staged.delete(key);
    const reread = new Map<ModelName, string[]>();
    for (const staged of visibility.pending) {
      if (this.staged.has(staged)) continue;
      this.staged.set(staged, new Set());
      const [model, id] = splitKey(staged);
      reread.set(model, [...(reread.get(model) ?? []), id]);
    }
    if (reread.size && !this.flag("absentAlwaysPasses")) this.sendRevalidation({ models: [], keys: [], ids: reread }, false);
  }

  private settle(events: { appeared: string[]; gained: string[]; invalidated: ModelName[]; plan: boolean }) {
    const visibility = this.evaluateReplica();
    this.stage(visibility);
    for (const model of MODELS) for (const id of [...this.data[model].keys()]) {
      if (visibility.rows[model].has(id)) continue;
      this.dropUnreadable(model, id);
    }
    for (const [id, row] of this.data.issue) if (row.note !== null && !visibility.notes.has(id)) this.data.issue.set(id, { ...row, note: null });
    // Staged rows: fetch their missing parents.
    const missing = new Map<ModelName, Set<string>>();
    for (const staged of visibility.pending) {
      const [model, id] = splitKey(staged);
      const row = this.data[model].get(id);
      if (!row) continue;
      for (const column of COLUMNS[model]) {
        if (column.kind !== "fk" || row[column.name] == null) continue;
        const parentId = String(row[column.name]);
        // A parent read missing at or after the row's copy stays missing; one read missing before it is asked again.
        if (this.data[column.target!].has(parentId) || (this.absent.get(k(column.target!, parentId)) ?? -1) >= (this.stamps.get(staged) ?? -1)) continue;
        let set = missing.get(column.target!);
        if (!set) missing.set(column.target!, (set = new Set()));
        set.add(parentId);
      }
    }
    for (const [model, ids] of missing) this.request({ t: "ids", model, ids: [...ids] });

    if (events.plan) {
      // A new plan: earlier actions were routed under the old one; nothing is pulled until the answer is in.
      this.requestFullRevalidation(true);
      return;
    }
    if (events.invalidated.length) this.requestRevalidation([...new Set(events.invalidated)]);
    for (const token of events.gained) {
      if (this.mode === "all") this.request({ t: "token", token, heldBefore: [...this.tokens].filter((held) => !events.gained.includes(held)) });
      else if (!this.flag("noLazyRevalidateOnGain")) this.requestRevalidation(MODELS);
    }
    for (const appeared of new Set(events.appeared)) {
      if (this.flag("noSubtreeOnAppear")) break;
      const [model, id] = splitKey(appeared);
      if (!this.data[model].has(id)) continue;
      const below = this.heldSubtree(model, id);
      if (this.mode === "all") this.request({ t: "subtree", model, id });
      const keys = [...this.keys].filter((key) => {
        const [keyModel, field, value] = key.split("|") as [ModelName, string, string];
        return value === id && COLUMNS[keyModel].some((column) => column.name === field && column.target === model);
      });
      if (keys.length || below.size) this.sendRevalidation({ models: [], keys, ids: below }, false);
    }
  }

  /**
   * A lazy answer read at an older position than the stream has reached: changes to its rows between the two were
   * filtered out (the client had no interest in them yet). Replays the log from the answer's stamp for just those
   * addresses (D4: each added address carries the position of the load that brought it).
   */
  private replaySince(result: LoadResult, keys: readonly string[], extraRows: readonly { model: ModelName; row: Row }[] = []): string[] {
    const appeared: string[] = [];
    if (this.mode !== "lazy" || result.stamp >= this.cursor || this.flag("noReplaySince")) return appeared;
    const addresses = new Set<string>();
    for (const { model, row } of [...result.rows, ...extraRows]) addresses.add(k(model, row.id));
    for (const key of keys) for (const address of this.keyAddresses(key)) addresses.add(address);
    if (!addresses.size) return appeared;
    const replay = this.world.pull(this.session, result.stamp, result.tokens, addresses, result.planVersion);
    if (replay.t === "revalidate") {
      this.requestFullRevalidation(false);
      return appeared;
    }
    this.onLog?.(`${this.name} replay ${result.stamp}→${this.cursor} [${[...addresses]}]: ${replay.messages.map((m) => (m.t === "upsert" ? `+${m.model}:${m.id}@${m.stamp}` : m.t === "delete" ? `-${m.model}:${m.id}@${m.stamp}` : m.t)).join(" ")}`);
    // Rows the replay brought are the answer's too: what follows (a token change, a bulk invalidation) covers them.
    const rows = [...result.rows, ...extraRows].map(({ model, row }) => ({ model, id: row.id }));
    for (const message of replay.messages) {
      if (message.t === "upsert" && message.stamp <= this.cursor) {
        if (!this.data[message.model].has(message.id) && !this.wanted(message.model, message.row)) continue;
        if (this.applyRow(message.model, message.row, message.stamp, false, false)) appeared.push(k(message.model, message.id));
        rows.push({ model: message.model, id: message.id });
      } else if (message.t === "delete" && message.stamp <= this.cursor) this.applyDelete(message.model, message.id, message.stamp);
    }
    const idsOf = (models: Set<ModelName> | null) => {
      const ids = new Map<ModelName, string[]>();
      for (const { model, id } of rows) if (!models || models.has(model)) ids.set(model, [...new Set([...(ids.get(model) ?? []), id])]);
      return ids;
    };
    // The viewer's tokens changed since the answer was read (even lost and regained): what it covers may have been
    // routed elsewhere meanwhile. Ask again.
    if (replay.messages.some((message) => message.t === "tokens") && !this.flag("noReplaySince")) this.sendRevalidation({ models: [], keys: [...keys], ids: idsOf(null) }, false);
    // A bulk invalidation since the answer was read: the answer itself is stale for those models.
    const invalidated = new Set(replay.messages.flatMap((message) => (message.t === "invalidate" ? message.models : [])));
    if (invalidated.size && !this.flag("noReplaySince")) {
      this.sendRevalidation({ models: [], keys: keys.filter((key) => invalidated.has(key.split("|")[0] as ModelName)), ids: idsOf(invalidated) }, false);
    }
    return appeared;
  }

  private askedBeforeTokens(asked: number): boolean {
    return !this.flag("tokensOnlyAtCursor") && asked < this.tokensAsked;
  }

  /** An answer's tokens replace the client's; a change makes the answers to earlier requests stale. */
  private takeTokens(tokens: ReadonlySet<string>) {
    const changed = tokens.size !== this.tokens.size || [...tokens].some((token) => !this.tokens.has(token));
    this.tokens = new Set(tokens);
    if (changed) this.tokensAsked = this.asked + 1;
  }

  /** Tokens the client holds that an answer lacks are gone; a change makes the answers to earlier requests stale. */
  private dropTokensNotIn(tokens: ReadonlySet<string>) {
    const lost = [...this.tokens].filter((token) => !tokens.has(token));
    if (!lost.length) return;
    for (const token of lost) this.tokens.delete(token);
    this.tokensAsked = this.asked + 1;
  }

  /** A lazy answer computed before the client gained a token misses what that token grants: ask again. */
  private refreshIfTokensGrew(result: LoadResult, keys: readonly string[]) {
    if (this.mode !== "lazy" || !keys.length || this.flag("noLazyRevalidateOnGain")) return;
    if ([...this.tokens].some((token) => !result.tokens.has(token))) this.sendRevalidation({ models: [], keys, ids: new Map() }, false);
  }

  private withoutAbsent(): Data {
    // Parents known absent stay absent; `absentParentPasses` must not apply to them: drop their children's
    // pass by evaluating against data where the absent parent is replaced with nothing and marked "known".
    const view = emptyData();
    for (const model of MODELS) for (const [id, row] of this.data[model]) view[model].set(id, row);
    // Parents the server deleted (or took out of reach) are known gone, not "not yet shipped", for rows whose copy is
    // no newer: a row the server sent after the parent left was readable then, so the parent may be back.
    const gone = (key: string) => Math.max(this.absent.get(key) ?? -1, this.flag("stageDeletedParents") ? -1 : (this.tombs.get(key) ?? -1));
    // A child whose edge points at a known-absent parent: drop that column so its edge term fails.
    for (const model of MODELS) for (const [id, row] of view[model]) {
      let changed: Record<string, unknown> | null = null;
      for (const column of COLUMNS[model]) {
        if (column.kind !== "fk" || row[column.name] == null) continue;
        const parentId = String(row[column.name]);
        const parentGone = gone(k(column.target!, parentId));
        const blocked = parentGone >= 0 && (this.stamps.get(k(model, id)) ?? -1) <= parentGone;
        if (blocked && !this.data[column.target!].has(parentId)) (changed ??= { ...row })[column.name] = null;
      }
      if (changed) view[model].set(id, changed as Row);
    }
    return view;
  }

  private request(request: LoadRequest, key?: string) {
    this.inbox.push({ kind: "load", request, result: this.world.load(this.session, request), ...(key ? { key } : {}), asked: ++this.asked });
  }

  private hasDependents(model: ModelName, id: string): boolean {
    for (const child of MODELS) for (const column of COLUMNS[child]) {
      if (column.target !== model) continue;
      for (const row of this.data[child].values()) if (row[column.name] === id) return true;
    }
    return false;
  }

  /** Held ancestors (through foreign keys) of held rows whose copy is newer than `stamp`. */
  private aboveNewer(stamp: number): Set<string> {
    const out = new Set<string>();
    const pending: [ModelName, Row][] = [];
    for (const model of MODELS) for (const row of this.data[model].values()) if ((this.stamps.get(k(model, row.id)) ?? -1) > stamp) pending.push([model, row]);
    while (pending.length) {
      const [model, row] = pending.pop()!;
      for (const column of COLUMNS[model]) {
        if (column.kind !== "fk" || row[column.name] == null) continue;
        const parentKey = k(column.target!, String(row[column.name]));
        const parent = this.data[column.target!].get(String(row[column.name]));
        if (!parent || out.has(parentKey)) continue;
        out.add(parentKey);
        pending.push([column.target!, parent]);
      }
    }
    return out;
  }

  /** Held rows below a row through foreign keys, transitively. */
  private heldSubtree(model: ModelName, id: string): Map<ModelName, string[]> {
    const out = new Map<ModelName, string[]>();
    const seen = new Set([k(model, id)]);
    const pending: [ModelName, string][] = [[model, id]];
    while (pending.length) {
      const [parentModel, parentId] = pending.shift()!;
      for (const child of MODELS) for (const row of this.data[child].values()) {
        if (seen.has(k(child, row.id))) continue;
        if (!COLUMNS[child].some((column) => column.target === parentModel && row[column.name] === parentId)) continue;
        seen.add(k(child, row.id));
        out.set(child, [...(out.get(child) ?? []), row.id]);
        pending.push([child, row.id]);
      }
    }
    return out;
  }

  /** Lazy: read a coverage key. */
  loadKey(model: ModelName, field: string, value: string) {
    this.request({ t: "key", model, field, value }, `${model}|${field}|${value}`);
  }

  /** Lazy: drop a coverage key and the rows only it needed (edge parents of kept rows stay pinned). */
  evict(key: string) {
    this.keys.delete(key);
    const needed = new Set<string>();
    for (const model of MODELS) for (const row of this.data[model].values()) if (this.wanted(model, row)) needed.add(k(model, row.id));
    let grew = true;
    while (grew) {
      grew = false;
      for (const needKey of [...needed]) {
        const [model, id] = splitKey(needKey);
        const row = this.data[model].get(id);
        if (!row) continue;
        for (const column of COLUMNS[model]) {
          if (column.kind !== "fk" || row[column.name] == null) continue;
          const parent = k(column.target!, String(row[column.name]));
          if (this.data[column.target!].has(String(row[column.name])) && !needed.has(parent)) {
            needed.add(parent);
            grew = true;
          }
        }
      }
    }
    for (const model of MODELS) for (const id of [...this.data[model].keys()]) {
      if (needed.has(k(model, id))) continue;
      this.data[model].delete(id);
      this.stamps.delete(k(model, id));
    }
  }

  requestFullRevalidation(blocking = true) {
    if (blocking) this.awaitingFull = true;
    const ids = new Map<ModelName, string[]>();
    for (const model of MODELS) ids.set(model, [...this.data[model].keys()]);
    this.sendRevalidation({ models: this.mode === "all" ? MODELS : [], keys: [...this.keys], ids }, true);
  }

  private requestRevalidation(models: readonly ModelName[]) {
    const ids = new Map<ModelName, string[]>();
    for (const model of models) ids.set(model, [...this.data[model].keys()]);
    const keys = [...this.keys].filter((key) => models.includes(key.split("|")[0] as ModelName));
    this.sendRevalidation({ models: this.mode === "all" ? models : [], keys, ids }, false);
  }

  private sendRevalidation(requested: Scope, full: boolean) {
    // Held rows of each key are re-read by id too: a row the key no longer returns may have moved (still readable),
    // not gone, and only an id answer can tell.
    const ids = new Map<ModelName, string[]>([...requested.ids].map(([model, list]) => [model, [...list]]));
    if (!this.flag("keyRemovalWithoutIds")) {
      for (const key of requested.keys) {
        const [model, field, value] = key.split("|") as [ModelName, string, string];
        for (const row of this.data[model].values()) {
          if (String(row[field]) !== value) continue;
          const list = ids.get(model) ?? [];
          if (!list.includes(row.id)) list.push(row.id);
          ids.set(model, list);
        }
      }
    }
    const scope: Scope = { ...requested, ids };
    this.onLog?.(`${this.name} revalidate? keys=${JSON.stringify(scope.keys)} ids=${JSON.stringify([...scope.ids].filter(([, ids]) => ids.length))} models=${scope.models.length} full=${full}`);
    this.world.recomputeViewer(this.session.viewer);
    const result = this.world.load(this.session, scope.models.length ? { t: "all" } : { t: "ids", model: "user", ids: [] });
    const keyResults = new Map<string, LoadResult>();
    for (const key of scope.keys) {
      const [model, field, value] = key.split("|") as [ModelName, string, string];
      keyResults.set(key, this.world.load(this.session, { t: "key", model, field, value }));
    }
    for (const [model, ids] of scope.ids) if (ids.length) keyResults.set(`ids:${model}`, this.world.load(this.session, { t: "ids", model, ids }));
    this.inbox.push({ kind: "revalidate", scope, result, keyResults, full, asked: ++this.asked });
  }

  private applyRevalidation(pending: Extract<Pending, { kind: "revalidate" }>) {
    const { scope, result } = pending;
    if (!pending.full && this.awaitingFull && !this.flag("applyPreTokenAnswers")) {
      // A full revalidation is replacing everything: this partial one is asked again once it lands.
      this.deferredScopes.push(scope);
      return;
    }
    const beforeFull = result.stamp < this.baseline || (!pending.full && pending.asked < this.fullAsked);
    if (result.planVersion < this.planVersion || ((this.tokensPending || result.stamp < this.tokensChangedAt || beforeFull || this.askedBeforeTokens(pending.asked)) && !this.flag("applyPreTokenAnswers"))) {
      // Computed under an access plan this client already moved past, or before its tokens last changed: ask again.
      if (pending.full) {
        this.awaitingFull = false;
        this.requestFullRevalidation(true);
      } else this.sendRevalidation(scope, false);
      return;
    }
    const stamp = result.stamp;
    const returned = new Set<string>();
    const appeared: string[] = [];
    const take = (answer: LoadResult) => {
      // Lazy: refresh what is still held or covered (and their parents); rows evicted since the request stay out.
      const keep = (model: ModelName, row: Row) => this.mode === "all" || this.data[model].has(row.id) || this.wanted(model, row);
      const kept = answer.rows.filter(({ model, row }) => keep(model, row));
      // Their parents, transitively (the answer ships every visible ancestor an edge needs).
      const parents = new Set<string>();
      const byKey = new Map(answer.rows.map(({ model, row }) => [k(model, row.id), { model, row }]));
      const pending = [...kept];
      while (pending.length) {
        const { model, row } = pending.pop()!;
        for (const column of COLUMNS[model]) {
          if (column.kind !== "fk" || row[column.name] == null) continue;
          const parentKey = k(column.target!, String(row[column.name]));
          if (parents.has(parentKey)) continue;
          parents.add(parentKey);
          const parent = byKey.get(parentKey);
          if (parent) pending.push(parent);
        }
      }
      for (const { model, row } of answer.rows) {
        returned.add(k(model, row.id));
        if (!keep(model, row) && !parents.has(k(model, row.id))) continue;
        if (this.applyRow(model, row, answer.stamp, true, false)) appeared.push(k(model, row.id));
      }
    };
    if (scope.models.length) take(result);
    for (const answer of pending.keyResults.values()) take(answer);
    appeared.push(...this.replaySince(result, scope.keys, [...pending.keyResults.values()].flatMap((answer) => answer.rows)));
    // Only a stale answer predates a token the client holds (it was asked again above); one that isn't names the
    // tokens the server holds at its stamp, which the client takes below.
    if (this.flag("tokensOnlyAtCursor")) this.refreshIfTokensGrew(result, scope.keys);
    // Held rows in scope the answer lacks are gone (unless the stream brought a newer copy since).
    const remove = (model: ModelName, id: string) => {
      const key = k(model, id);
      if (returned.has(key)) return;
      const held = this.stamps.get(key);
      if (held === undefined || held > stamp) return;
      this.data[model].delete(id);
      this.stamps.delete(key);
      this.tombs.set(key, Math.max(stamp, this.tombs.get(key) ?? 0));
    };
    for (const model of scope.models) for (const id of [...this.data[model].keys()]) remove(model, id);
    for (const [model, ids] of scope.ids) for (const id of ids) {
      remove(model, id);
      this.staged.delete(k(model, id));
    }
    for (const key of scope.keys) {
      const [model, field, value] = key.split("|") as [ModelName, string, string];
      for (const row of [...this.data[model].values()]) if (String(row[field]) === value) remove(model, row.id);
    }
    // Tokens: an answer that isn't stale names the session's at `stamp` (no tokens action came between `stamp` and the
    // cursor, or it would be stale). Tokens it lacks are gone (a claim the session lost; the log doesn't carry it).
    // Tokens it adds come with the stream instead, unless a full revalidation at the cursor repositions it: rows only
    // they grant would be held without the stream routing their changes (a socket's session can lag the requests').
    const repositions = pending.full && stamp >= this.cursor;
    const adopt = this.flag("tokensOnlyAtCursor") ? stamp >= this.cursor : repositions;
    const gained = adopt ? [...result.tokens].filter((token) => !this.tokens.has(token)) : [];
    if (adopt) this.takeTokens(result.tokens);
    else if (!this.flag("tokensOnlyAtCursor")) this.dropTokensNotIn(result.tokens);
    if (pending.full) {
      this.baseline = Math.max(this.baseline, stamp);
      this.fullAsked = Math.max(this.fullAsked, pending.asked);
    }
    if (pending.full && this.awaitingFull) {
      this.awaitingFull = false;
      this.planVersion = Math.max(this.planVersion, result.planVersion);
      for (const load of this.deferred.splice(0)) this.request(load.request, load.key);
      for (const deferred of this.deferredScopes.splice(0)) this.sendRevalidation(deferred, false);
      this.cursor = Math.max(this.cursor, stamp);
    }
    // A full revalidation read everything held: rows it brought need no reads of their own, except above rows the
    // stream brought newer copies of (the answer didn't replace those, and they were evaluated against older parents).
    this.settle({ appeared: pending.full ? appeared.filter((key) => this.aboveNewer(stamp).has(key)) : appeared, gained, invalidated: [], plan: false });
  }
}
