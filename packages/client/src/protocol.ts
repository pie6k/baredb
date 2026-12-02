export type { Op, RowData, SyncAction, SyncPacket, TransactionRejection, WireTransaction } from "@baredb/core";

export interface Transport {
  send(txs: readonly import("@baredb/core").WireTransaction[]): void;
}
