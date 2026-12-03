import type { LoadMode, PersistDelta, PersistRow, SessionState, WireRow, WireTransaction } from "@clientdb/core";
import type { AnySchema } from "@clientdb/schema";

/** What a client restores at startup. */
export interface StoredState {
  /** Wire rows (`[...fields, revision, groups]`) per model whose stored shape is still current. */
  readonly rows: Readonly<Record<string, readonly WireRow[]>>;
  readonly groups: readonly string[];
  /** Null when only the outbox survived (no rows, groups or position): load afresh, then send it. */
  readonly syncId: string | null;
  /** Unconfirmed transactions of every session and tab, in commit order. */
  readonly outbox: readonly WireTransaction[];
  /** Models whose stored rows were dropped because their shape changed: re-fetch them, then call `refetched`. */
  readonly staleModels: readonly string[];
  /** The session the stored data belongs to (as verified by the server when it was stored). */
  readonly session: SessionState | undefined;
}

/**
 * Persistent client storage (`indexedDbStorage`; SQLite in Swift). Server-confirmed state arrives as
 * persist deltas from the replica; the outbox is a durable journal shared by all tabs.
 */
export interface ClientStorage {
  /** Null when nothing usable is stored (first run, or a different schema altogether) and the outbox is empty. */
  load(): Promise<StoredState | null>;
  /** The stale models' rows were fetched and written again: stop reporting them as stale (until then, every load does). */
  refetched(models: readonly string[]): Promise<void>;
  /** Server-confirmed rows (null row = gone), the sync id and the viewer's groups. */
  write(delta: PersistDelta): Promise<void>;
  /** Replaces everything stored with a full snapshot (a tab taking over as leader). */
  writeAll(rows: readonly PersistRow[], meta: { readonly syncId: string | null; readonly groups: readonly string[] }): Promise<void>;
  outbox(): Promise<WireTransaction[]>;
  outboxPut(transactions: readonly WireTransaction[]): Promise<void>;
  outboxDelete(transactionIds: readonly string[]): Promise<void>;
  /** Records the session (viewer, claims, read-only) the stored data belongs to. */
  setSession(session: SessionState): Promise<void>;
  /** Deletes every stored row, the outbox and the sync position (sign-out, or another viewer signed in). */
  clear(): Promise<void>;
  close(): Promise<void>;
}

/** What the client tells its storage. */
export interface StorageOptions {
  /**
   * The client's load mode: a model loaded whole in one mode holds only some rows in another, so stored rows of a
   * model whose treatment changed (lazy or whole) are dropped and reported stale.
   */
  readonly load: LoadMode;
}

/** Storage for a schema: what `storage: indexedDb()` passes to `createDatabaseClient`. */
export type StorageFactory = (schema: AnySchema, options: StorageOptions) => ClientStorage;
