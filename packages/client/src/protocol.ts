export type { Op, RowData, SyncAction, SyncPacket, TxRejection, WireTx } from "@clientdb/core";

export interface Transport {
  send(txs: readonly import("@clientdb/core").WireTx[]): void;
}
