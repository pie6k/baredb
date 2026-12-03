/**
 * Latency histogram for millisecond values: 0.1 ms buckets up to 100 ms, 1 ms buckets up to 10 s, and an
 * overflow bucket. Histograms from many processes merge by adding their counts.
 */
const FINE = 1000;
const COARSE = 9900;
const SIZE = FINE + COARSE + 1;

export class Histogram {
  readonly counts: Uint32Array;
  max = 0;
  sum = 0;
  total = 0;

  constructor() {
    this.counts = new Uint32Array(SIZE);
  }

  record(milliseconds: number) {
    const value = milliseconds < 0 ? 0 : milliseconds;
    const bucket = value < 100 ? Math.floor(value * 10) : value < 10_000 ? FINE + Math.floor(value - 100) : SIZE - 1;
    this.counts[bucket]!++;
    this.total++;
    this.sum += value;
    if (value > this.max) this.max = value;
  }

  merge(other: SerializedHistogram) {
    for (let index = 0; index < SIZE; index++) this.counts[index]! += other.counts[index] ?? 0;
    this.total += other.total;
    this.sum += other.sum;
    if (other.max > this.max) this.max = other.max;
  }

  /** The upper edge of the bucket holding the `percent`-th percentile. */
  percentile(percent: number): number {
    if (this.total === 0) return 0;
    const rank = Math.ceil((percent / 100) * this.total);
    let seen = 0;
    for (let index = 0; index < SIZE; index++) {
      seen += this.counts[index]!;
      if (seen >= rank) {
        const upper = index < FINE ? (index + 1) / 10 : index < SIZE - 1 ? 100 + (index - FINE) + 1 : this.max;
        return Math.min(upper, this.max);
      }
    }
    return this.max;
  }

  mean(): number {
    return this.total === 0 ? 0 : this.sum / this.total;
  }

  serialize(): SerializedHistogram {
    return { counts: Array.from(this.counts), total: this.total, sum: this.sum, max: this.max };
  }

  summary() {
    const round = (value: number) => Math.round(value * 10) / 10;
    return { count: this.total, p50: round(this.percentile(50)), p95: round(this.percentile(95)), p99: round(this.percentile(99)), max: round(this.max), mean: round(this.mean()) };
  }
}

export interface SerializedHistogram {
  readonly counts: readonly number[];
  readonly total: number;
  readonly sum: number;
  readonly max: number;
}

export type LatencySummary = ReturnType<Histogram["summary"]>;

/** Wall-clock milliseconds with sub-millisecond resolution, comparable across processes on one machine. */
export function now(): number {
  return performance.timeOrigin + performance.now();
}
