export type { Operation, RowData, SyncAction, SyncPacket, TransactionRejection, WireTransaction } from "@baredb/core";

export interface Transport {
  send(transactions: readonly import("@baredb/core").WireTransaction[]): void;
}
