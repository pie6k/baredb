export type { Operation, RowData, SyncAction, SyncPacket, TransactionRejection, WireTransaction } from "@clientdb/core";

export interface Transport {
  send(transactions: readonly import("@clientdb/core").WireTransaction[]): void;
}
