import type { ClientCore } from "./client";
import type { WireTx } from "./protocol";

/** Persistent client storage (see `indexedDbStorage`). */
export interface ClientStorage {
  /**
   * Loads stored rows, groups, last sync id and outbox into the client. Returns false when there is
   * nothing usable (first run or a schema change); the caller then bootstraps from the network.
   */
  load(core: ClientCore, options?: { restoreOutbox?: boolean }): Promise<boolean>;
  /**
   * Starts persisting the client's server-confirmed changes and outbox (only one tab, the leader, does
   * this). `dump` first writes everything the client currently holds (a follower promoted to leader).
   */
  attach(core: ClientCore, options?: { dump?: boolean }): void;
  saveOutbox(txs: readonly WireTx[]): Promise<void>;
  /** Transactions relayed by follower tabs that the leader must deliver even if their tab closes. */
  loadRelay(): Promise<WireTx[]>;
  saveRelay(txs: readonly WireTx[]): Promise<void>;
  close(): Promise<void>;
}
