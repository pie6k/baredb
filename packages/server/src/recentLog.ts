import type { LogEntry } from "./drain";

const key = (tenantId: string, token: string) => `${tenantId}\u0000${token}`;

/** The index of the first position in `positions` (ascending) above `position`. */
function after(positions: readonly number[], position: number): number {
  let low = 0;
  let high = positions.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (positions[middle]! <= position) low = middle + 1;
    else high = middle;
  }
  return low;
}

/**
 * The newest log entries this process published, up to `limit`, in position order without gaps. Catch-ups (polls,
 * reconnects, interest replays) whose range it holds read it instead of the log table. Published entries are committed
 * and the log never changes below its head, so a held range is exactly what the table holds.
 *
 * Row entries are indexed by the tokens and edge keys that route them, so a poll reads only the entries that may reach
 * its viewer; every other entry (tokens, invalidations, plans, confirmations, entries for every tenant) is read by all.
 */
export class RecentLog {
  private entries: LogEntry[] = [];
  private start = 0;
  private byToken = new Map<string, number[]>();
  private always: number[] = [];

  constructor(private readonly limit: number) {}

  /** Entries must come in order; one after a gap starts over. */
  append(entry: LogEntry) {
    if (this.limit <= 0) return;
    const last = this.last;
    if (last && entry.position !== last.position + 1) this.clear();
    this.entries.push(entry);
    this.index(entry);
    if (this.entries.length - this.start > this.limit) this.start++;
    // Amortized O(1) trimming: drop the evicted prefix once it's as long as what's kept.
    if (this.start >= this.entries.length - this.start) {
      this.entries = this.entries.slice(this.start);
      this.start = 0;
      this.trimIndex(this.entries[0]?.position ?? Infinity);
    }
  }

  private index(entry: LogEntry) {
    const action = entry.action;
    if (action.kind !== "row" || entry.tenantId === "*") {
      this.always.push(entry.position);
      return;
    }
    for (const token of new Set([...action.tokens, ...action.edgeKeys])) {
      const name = key(entry.tenantId, token);
      const positions = this.byToken.get(name);
      if (positions) positions.push(entry.position);
      else this.byToken.set(name, [entry.position]);
    }
  }

  private trimIndex(first: number) {
    this.always = this.always.slice(after(this.always, first - 1));
    for (const [name, positions] of this.byToken) {
      const kept = positions.slice(after(positions, first - 1));
      if (kept.length) this.byToken.set(name, kept);
      else this.byToken.delete(name);
    }
  }

  /** The last entry appended, if it still holds it. */
  get last(): LogEntry | undefined {
    return this.entries.length > this.start ? this.entries[this.entries.length - 1] : undefined;
  }

  get size(): number {
    return this.entries.length - this.start;
  }

  clear() {
    this.entries = [];
    this.start = 0;
    this.byToken.clear();
    this.always = [];
  }

  /** The entries with `since < position <= head`, or null when it doesn't hold the range. */
  select(since: number, head: number): LogEntry[] | null {
    if (head <= since) return [];
    const first = this.entries[this.start];
    const last = this.last;
    if (!first || !last || first.position > since + 1 || last.position < head) return null;
    const from = this.start + (since + 1 - first.position);
    return this.entries.slice(from, from + (head - since));
  }

  /**
   * The entries of `select(since, head)` that may reach a viewer of `tenantId` holding `tokens`, in order: row entries
   * routed to one of the tokens, and every other entry. When the range changes the viewer's tokens, every entry (the
   * new tokens route later entries). Null when it doesn't hold the range.
   */
  selectFor(since: number, head: number, tenantId: string, viewerId: string | null, tokens: Iterable<string>): LogEntry[] | null {
    if (head <= since) return [];
    const first = this.entries[this.start];
    const last = this.last;
    if (!first || !last || first.position > since + 1 || last.position < head) return null;
    const at = (position: number) => this.entries[this.start + (position - first.position)]!;
    const positions: number[] = [];
    for (let index = after(this.always, since); index < this.always.length && this.always[index]! <= head; index++) {
      const entry = at(this.always[index]!);
      if (entry.action.kind === "tokens" && entry.tenantId === tenantId && entry.action.viewer === viewerId) return this.select(since, head);
      positions.push(entry.position);
    }
    for (const token of tokens) {
      const list = this.byToken.get(key(tenantId, token));
      if (!list) continue;
      for (let index = after(list, since); index < list.length && list[index]! <= head; index++) positions.push(list[index]!);
    }
    positions.sort((a, b) => a - b);
    const out: LogEntry[] = [];
    let previous = -1;
    for (const position of positions) {
      if (position === previous) continue;
      previous = position;
      out.push(at(position));
    }
    return out;
  }
}
