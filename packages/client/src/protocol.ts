export type { Op, RowData, SyncAction, SyncPacket, TxRejection, WireTx } from "@baredb/core";

export interface Transport {
  send(txs: readonly import("@baredb/core").WireTx[]): void;
}
