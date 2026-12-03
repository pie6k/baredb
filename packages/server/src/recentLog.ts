import type { LogAction, LogBatch } from "./engine";
import { isDenyGroup } from "./permissions/routing";

/** Positions of actions in the log, in log order: sync id and index in the batch's actions. */
class Postings {
  readonly syncIds: number[] = [];
  readonly indexes: number[] = [];

  add(syncId: number, index: number) {
    this.syncIds.push(syncId);
    this.indexes.push(index);
  }

  /** The first position with a sync id above `syncId`. */
  after(syncId: number): number {
    let low = 0;
    let high = this.syncIds.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (this.syncIds[middle]! <= syncId) low = middle + 1;
      else high = middle;
    }
    return low;
  }
}

function post(index: Map<string, Postings>, key: string, syncId: number, position: number) {
  let postings = index.get(key);
  if (!postings) index.set(key, (postings = new Postings()));
  postings.add(syncId, position);
}

const groupKey = (tenantId: string, group: string) => `${tenantId}\u0000${group}`;
const rowKey = (tenantId: string, model: string, id: string) => `${tenantId}\u0000${model}\u0000${id}`;

/** What a batch counts against the limit: its actions, and the batch itself so empty ones count too. */
const weight = (batch: LogBatch) => {
  return batch.actions.length + 1;
};

/**
 * The newest log batches this process published, up to `limit` actions, in sync-id order without gaps, indexed by
 * the groups their row actions route to (new and old), by row and by client id. Catch-ups (polls, reconnects) whose
 * range it holds read it instead of the log table, and visit only the actions of rows that touched the viewer's
 * groups. Published batches are committed and the log never changes below its head, so a held range is exactly
 * what the table holds.
 */
export class RecentLog {
  private batches: LogBatch[] = [];
  private start = 0;
  /** Weight of the batches from `start`, and of the evicted ones before it that the arrays and indexes still hold. */
  private held = 0;
  private evicted = 0;
  private byGroup = new Map<string, Postings>();
  private byRow = new Map<string, Postings>();
  private byClient = new Map<string, Postings>();
  private invalidations = new Map<string, Postings>();

  constructor(private readonly limit: number) {}

  /** Batches must come in order; one after a gap, or one heavier than the limit, starts over. */
  append(batch: LogBatch) {
    if (this.limit <= 0) return;
    const last = this.batches[this.batches.length - 1];
    if ((last && batch.syncId !== last.syncId + 1) || weight(batch) > this.limit) this.clear();
    if (weight(batch) > this.limit) return;
    this.batches.push(batch);
    this.index(batch);
    this.held += weight(batch);
    while (this.held > this.limit) {
      const dropped = weight(this.batches[this.start++]!);
      this.held -= dropped;
      this.evicted += dropped;
    }
    // Amortized O(1) trimming: drop the evicted prefix once it's as heavy as what's kept, and index the rest again.
    if (this.evicted >= this.held) {
      this.batches = this.batches.slice(this.start);
      this.start = 0;
      this.evicted = 0;
      this.clearIndexes();
      for (const kept of this.batches) this.index(kept);
    }
  }

  /** The last batch appended, if it still holds it. */
  get last(): LogBatch | undefined {
    return this.batches.length > this.start ? this.batches[this.batches.length - 1] : undefined;
  }

  /** Actions held, plus one per batch: never above the limit. */
  get size(): number {
    return this.held;
  }

  clear() {
    this.batches = [];
    this.start = 0;
    this.held = 0;
    this.evicted = 0;
    this.clearIndexes();
  }

  /**
   * The tenant's actions with `since < syncId <= head` that compacting the range for a viewer of `groups` can turn
   * into something (every action of each row that routed to one of them before or after a change, and every
   * invalidation), in log order; and the transactions of `clientIds` in the range. Null when it doesn't hold the range.
   */
  select(tenantId: string, since: number, head: number, groups: Iterable<string>, clientIds: Iterable<string>): { actions: LogAction[]; confirmed: string[] } | null {
    if (!this.holds(since, head)) return null;
    const rows = new Set<string>();
    for (const group of groups) {
      const postings = this.byGroup.get(groupKey(tenantId, group));
      if (!postings) continue;
      for (let at = postings.after(since); at < postings.syncIds.length && postings.syncIds[at]! <= head; at++) {
        const action = this.action(postings.syncIds[at]!, postings.indexes[at]!);
        if (action.kind === "row") rows.add(rowKey(tenantId, action.model, action.id));
      }
    }
    const positions: [number, number][] = [];
    const collect = (postings: Postings | undefined) => {
      if (!postings) return;
      for (let at = postings.after(since); at < postings.syncIds.length && postings.syncIds[at]! <= head; at++) positions.push([postings.syncIds[at]!, postings.indexes[at]!]);
    };
    for (const row of rows) collect(this.byRow.get(row));
    collect(this.invalidations.get(tenantId));
    positions.sort((left, right) => left[0] - right[0] || left[1] - right[1]);
    const confirmed: string[] = [];
    for (const clientId of clientIds) {
      const postings = this.byClient.get(groupKey(tenantId, clientId));
      if (!postings) continue;
      for (let at = postings.after(since); at < postings.syncIds.length && postings.syncIds[at]! <= head; at++) {
        const transactionId = this.batch(postings.syncIds[at]!).clientTransactionId;
        if (transactionId) confirmed.push(transactionId);
      }
    }
    return { actions: positions.map(([syncId, index]) => this.action(syncId, index)), confirmed };
  }

  private holds(since: number, head: number): boolean {
    if (head <= since) return true;
    const first = this.batches[this.start];
    const last = this.batches[this.batches.length - 1];
    return first !== undefined && last !== undefined && first.syncId <= since + 1 && last.syncId >= head;
  }

  private batch(syncId: number): LogBatch {
    return this.batches[this.start + (syncId - this.batches[this.start]!.syncId)]!;
  }

  private action(syncId: number, index: number): LogAction {
    return this.batch(syncId).actions[index]!;
  }

  private index(batch: LogBatch) {
    const { syncId, tenantId } = batch;
    if (batch.clientId !== null) post(this.byClient, groupKey(tenantId, batch.clientId), syncId, 0);
    batch.actions.forEach((action, position) => {
      if (action.kind === "invalidate") post(this.invalidations, tenantId, syncId, position);
      if (action.kind !== "row") return;
      post(this.byRow, rowKey(tenantId, action.model, action.id), syncId, position);
      // Only allow groups make a row visible (deny groups only veto), so they are all a viewer can be reached by.
      for (const group of action.groups) if (!isDenyGroup(group)) post(this.byGroup, groupKey(tenantId, group), syncId, position);
      for (const group of action.oldGroups) if (!isDenyGroup(group)) post(this.byGroup, groupKey(tenantId, group), syncId, position);
    });
  }

  private clearIndexes() {
    this.byGroup = new Map();
    this.byRow = new Map();
    this.byClient = new Map();
    this.invalidations = new Map();
  }
}
