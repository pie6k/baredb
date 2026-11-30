/** Wire format shared by the client, the loopback test server and the real server. */

export type RowData = Record<string, unknown>;

export type Op =
  | { readonly op: "create"; readonly model: string; readonly id: string; readonly data: RowData }
  | { readonly op: "update"; readonly model: string; readonly id: string; readonly data: RowData }
  | { readonly op: "delete"; readonly model: string; readonly id: string }
  | { readonly op: "archive"; readonly model: string; readonly id: string; readonly archivedAt: number; readonly archivedBy: string | null }
  | { readonly op: "unarchive"; readonly model: string; readonly id: string }
  /** Re-creates hard-deleted rows (undo of a delete) with their original ids. */
  | { readonly op: "restore"; readonly rows: readonly { readonly model: string; readonly data: RowData }[] }
  /** Custom server mutator call. */
  | { readonly op: "call"; readonly name: string; readonly args: unknown };

export interface WireTx {
  readonly clientId: string;
  readonly clientTxId: string;
  readonly ops: readonly Op[];
}

export type SyncAction =
  | {
      readonly type: "upsert";
      readonly model: string;
      readonly id: string;
      readonly rev: number;
      /** Full row for inserts and move-ins; changed fields only for plain updates. */
      readonly data: RowData;
      readonly full: boolean;
      readonly groups?: readonly string[];
    }
  /**
   * `moved`: the row still exists but left the viewer's groups (move-out); only that row is evicted.
   * Otherwise it was deleted on the server and owned children cascade.
   */
  | { readonly type: "delete"; readonly model: string; readonly id: string; readonly rev: number; readonly moved?: boolean }
  /** Bulk change on the server: re-fetch every visible row of the model and drop rows no longer present. */
  | { readonly type: "invalidate"; readonly model: string }
  /** Group membership change for the viewer (permission deltas). */
  | { readonly type: "groups"; readonly add: readonly string[]; readonly remove: readonly string[] };

export interface TxRejection {
  readonly clientTxId: string;
  readonly code: "Forbidden" | "AccessLost" | "Conflict" | "Validation" | "SchemaOutdated" | "NotFound";
  readonly message: string;
}

export interface SyncPacket {
  readonly syncId: string | null;
  readonly actions: readonly SyncAction[];
  readonly confirmed?: readonly string[];
  readonly rejected?: readonly TxRejection[];
}

export interface Transport {
  send(txs: readonly WireTx[]): void;
}
