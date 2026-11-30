import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

/** One cached chunk: the rows of one model in one group, as of `syncId`. Rows are wire arrays. */
export interface SnapshotChunk {
  readonly syncId: number;
  readonly rows: readonly unknown[][];
}

/**
 * Optional bootstrap cache. Groups make chunks shareable: every member of a group receives the same
 * rows, so a chunk built once serves all of them until the group's contents change.
 */
export interface SnapshotStore {
  get(key: string): Promise<SnapshotChunk | null>;
  put(key: string, chunk: SnapshotChunk): Promise<void>;
}

export class MemorySnapshotStore implements SnapshotStore {
  private readonly chunks = new Map<string, SnapshotChunk>();
  async get(key: string) {
    return this.chunks.get(key) ?? null;
  }
  async put(key: string, chunk: SnapshotChunk) {
    this.chunks.set(key, chunk);
  }
  get size() {
    return this.chunks.size;
  }
}

/** Stores chunks as JSON files; a stand-in for object storage (S3/R2) in single-node deployments. */
export class FsSnapshotStore implements SnapshotStore {
  constructor(private readonly directory: string) {}
  private path(key: string) {
    return join(this.directory, `${encodeURIComponent(key)}.json`);
  }
  async get(key: string) {
    try {
      return JSON.parse(await readFile(this.path(key), "utf8")) as SnapshotChunk;
    } catch {
      return null;
    }
  }
  async put(key: string, chunk: SnapshotChunk) {
    await mkdir(this.directory, { recursive: true });
    await writeFile(this.path(key), JSON.stringify(chunk));
  }
}
