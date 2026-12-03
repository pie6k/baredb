import type { LogBatch } from "./engine";

/**
 * The last `limit` log batches this process published, in sync-id order without gaps. Catch-ups (polls,
 * reconnects) whose range it holds read it instead of the log table. Published batches are committed and the
 * log never changes below its head, so a held range is exactly what the table holds.
 */
export class RecentLog {
  private batches: LogBatch[] = [];
  private start = 0;

  constructor(private readonly limit: number) {}

  /** Batches must come in order; one after a gap starts over from it. */
  append(batch: LogBatch) {
    if (this.limit <= 0) return;
    const last = this.batches[this.batches.length - 1];
    if (last && batch.syncId !== last.syncId + 1) this.clear();
    this.batches.push(batch);
    if (this.batches.length - this.start > this.limit) this.start++;
    // Amortized O(1) trimming: drop the evicted prefix once it's as long as what's kept.
    if (this.start >= this.limit) {
      this.batches = this.batches.slice(this.start);
      this.start = 0;
    }
  }

  clear() {
    this.batches = [];
    this.start = 0;
  }

  /** Batches with `since < syncId <= head`, or null when it doesn't hold all of them. */
  range(since: number, head: number): readonly LogBatch[] | null {
    if (head <= since) return [];
    const first = this.batches[this.start];
    const last = this.batches[this.batches.length - 1];
    if (!first || !last || first.syncId > since + 1 || last.syncId < head) return null;
    const from = this.start + (since + 1 - first.syncId);
    return this.batches.slice(from, from + (head - since));
  }
}
