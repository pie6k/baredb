import type { SerializedHistogram } from "./histogram";

/** A committed write: the key it wrote, its row, its team (who should receive it) and its commit time. */
export interface Stamp {
  readonly key: string;
  readonly model: string;
  readonly id: string;
  readonly at: number;
  readonly team?: number;
}

export interface WriterReport {
  readonly t: "report";
  readonly done: number;
  readonly failed: number;
  /** Writes the schedule asked for that weren't issued because too many were in flight. */
  readonly behind: number;
  readonly inFlight: number;
  readonly latency: SerializedHistogram;
}

export interface ClientReport {
  readonly t: "report";
  readonly connected: number;
  readonly failed: number;
  readonly messages: number;
  readonly bytes: number;
  /** Rows carrying a write key received (first time per client). */
  readonly received: number;
  /** Deliveries the stamps say should have happened to this worker's connected clients. */
  readonly expected: number;
  /** Commit → visible on the client. */
  readonly latency: SerializedHistogram;
  /** Request duration of HTTP pulls (polling clients) or bootstraps. */
  readonly requests: SerializedHistogram;
  readonly rows: number;
  readonly errors: readonly string[];
}

/** Where a written key sits in a wire row: any string field starting with `~`. */
export function rowKeys(row: readonly unknown[]): string[] {
  const keys: string[] = [];
  for (const value of row) {
    if (typeof value === "string" && value.charCodeAt(0) === 126) {
      const end = value.indexOf(" ");
      keys.push(end === -1 ? value : value.slice(0, end));
    }
  }
  return keys;
}
