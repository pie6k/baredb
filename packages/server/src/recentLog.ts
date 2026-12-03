import type { LogEntry } from "./drain";

/**
 * The newest log entries this process published, up to `limit`, in position order without gaps. Catch-ups (polls,
 * reconnects, interest replays) whose range it holds read it instead of the log table. Published entries are committed
 * and the log never changes below its head, so a held range is exactly what the table holds.
 */
export class RecentLog {
  private entries: LogEntry[] = [];
  private start = 0;

  constructor(private readonly limit: number) {}

  /** Entries must come in order; one after a gap starts over. */
  append(entry: LogEntry) {
    if (this.limit <= 0) return;
    const last = this.last;
    if (last && entry.position !== last.position + 1) this.clear();
    this.entries.push(entry);
    if (this.entries.length - this.start > this.limit) this.start++;
    // Amortized O(1) trimming: drop the evicted prefix once it's as long as what's kept.
    if (this.start >= this.entries.length - this.start) {
      this.entries = this.entries.slice(this.start);
      this.start = 0;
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
}
