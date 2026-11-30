import type { ClientCore } from "./client";
import type { SyncPacket, WireTx } from "./protocol";

export interface StoredMeta {
  readonly lastSyncId: string | null;
  readonly groups: readonly string[];
  readonly schemaHash: string;
}

/** Persistent client storage (see `indexedDbStorage`). */
export interface ClientStorage {
  /** Loads stored rows and outbox into the client. Returns false when there is nothing usable (first run, schema change). */
  hydrate(core: ClientCore): Promise<boolean>;
  /** Stores bootstrap rows (wire arrays). */
  putRows(model: string, rows: readonly unknown[][]): Promise<void>;
  /** Persists the server-confirmed effects of a packet the client just applied. */
  persistPacket(core: ClientCore, packet: SyncPacket): Promise<void>;
  saveMeta(meta: StoredMeta): Promise<void>;
  saveOutbox(txs: readonly WireTx[]): Promise<void>;
  close(): Promise<void>;
}
