/**
 * Wire protocol v2, shared by every client implementation and the server (`spec/protocol.md`,
 * `spec/protocol.schema.json`). Rows travel as arrays in schema field order; operations are keyed by field
 * name so the server can validate every name it writes.
 */
export const PROTOCOL_VERSION = 2;

export type RowData = Record<string, unknown>;

export type Operation =
  | { readonly type: "create"; readonly model: string; readonly id: string; readonly data: RowData }
  | { readonly type: "update"; readonly model: string; readonly id: string; readonly data: RowData }
  | { readonly type: "delete"; readonly model: string; readonly id: string }
  | { readonly type: "archive"; readonly model: string; readonly id: string; readonly archivedAt: number; readonly archivedBy: string | null }
  | { readonly type: "unarchive"; readonly model: string; readonly id: string }
  /** Re-creates hard-deleted rows (undo of a delete) with their original ids. */
  | { readonly type: "restore"; readonly rows: readonly { readonly model: string; readonly data: RowData }[] }
  /** Custom server mutator call. */
  | { readonly type: "call"; readonly name: string; readonly args: unknown };

export interface WireTransaction {
  readonly clientId: string;
  readonly clientTransactionId: string;
  readonly operations: readonly Operation[];
}

/** A row as stored and bootstrapped: `[...fields, revision, groups]`. */
export type WireRow = readonly unknown[];

export type SyncAction =
  /** Full row (schema field order), its revision and the groups through which the viewer sees it. */
  | { readonly type: "upsert"; readonly model: string; readonly id: string; readonly revision: number; readonly row: readonly unknown[]; readonly groups?: readonly string[] }
  /**
   * `moved`: the row still exists but left the viewer's groups (move-out); only that row is evicted.
   * Otherwise it was deleted on the server and owned children cascade.
   */
  | { readonly type: "delete"; readonly model: string; readonly id: string; readonly revision: number; readonly moved?: boolean }
  /** Bulk change on the server: re-fetch every visible row of the model and drop rows no longer present. */
  | { readonly type: "invalidate"; readonly model: string }
  /** Group membership change for the viewer (permission deltas). */
  | { readonly type: "groups"; readonly add: readonly string[]; readonly remove: readonly string[] };

export type RejectionCode = "Forbidden" | "AccessLost" | "Conflict" | "Validation" | "SchemaOutdated" | "NotFound";

export interface TransactionRejection {
  readonly clientTransactionId: string;
  readonly code: RejectionCode;
  readonly message: string;
}

export interface SyncPacket {
  readonly syncId: string | null;
  readonly actions: readonly SyncAction[];
  readonly confirmed?: readonly string[];
  readonly rejected?: readonly TransactionRejection[];
}

/** Resume point sent by `POST …/pull` and the WebSocket `hello`. */
export interface Hello {
  readonly protocol: number;
  readonly clientId: string;
  /** Last applied sync id; null for a client that needs a bootstrap. */
  readonly since: string | null;
  readonly knownGroups: readonly string[];
  /** Other client ids whose transactions this connection carries (multi-tab). */
  readonly clientIds?: readonly string[];
}

export interface PullRequest extends Hello {
  readonly since: string;
  /** Pushed before pulling, in one round trip. */
  readonly transactions?: readonly WireTransaction[];
  /** Transaction ids the client awaits; the server confirms those already applied. */
  readonly pending?: readonly string[];
}

/** The viewer the server verified for this session: a row of the viewer model, or null (anonymous). */
export type SessionViewer = { readonly model: string; readonly id: string } | null;

/**
 * A unit of loading: every row of `model` with `field = key` the viewer may read, or every row of the model
 * when `field` is null (`key` is then null). `field` is one of the model's load keys.
 */
export interface LoadKey {
  readonly model: string;
  readonly field: string | null;
  readonly key: unknown;
}

/** Answer to `POST …/partial`: the loaded rows (with their eager-relation cascade) and every load key they complete. */
export interface LoadResult {
  readonly actions: readonly SyncAction[];
  readonly covered: readonly LoadKey[];
}

export type WhereOperator = "is" | "in" | "gt" | "gte" | "lt" | "lte" | "contains" | "startsWith" | "endsWith";

/** One condition of a `where`: `field op value`. `mode: "insensitive"` only goes with the text operators. */
export interface QueryCondition {
  readonly field: string;
  readonly op: WhereOperator;
  readonly value: unknown;
  readonly mode?: "insensitive";
}

export type QueryOrder = readonly [field: string, direction: "asc" | "desc"];

/** A position in a query's order: the order field's value (null without `orderBy`) and the id of the last row of a page. */
export interface QueryCursor {
  readonly value: unknown;
  readonly id: string;
}

/** Body of `POST …/query`: one page of the rows of `model` matching every condition, in order. */
export interface QueryRequest {
  readonly model: string;
  readonly where: readonly QueryCondition[];
  /** Ties (and queries without `orderBy`) are ordered by id. */
  readonly orderBy: QueryOrder | null;
  readonly limit: number;
  /** The page after this position (`cursor` of the previous page), or null for the first page. */
  readonly after: QueryCursor | null;
}

/** Answer to `POST …/query`: the matching rows (with their eager-relation cascade), their ids in order, and the next page's cursor. */
export interface QueryResult extends LoadResult {
  readonly ids: readonly string[];
  /** Null when this was the last page. */
  readonly cursor: QueryCursor | null;
}

/** NDJSON lines of `GET …/bootstrap` and `POST …/pull`. */
export type StreamMessage =
  | { readonly t: "meta"; readonly protocol: number; readonly syncId: string; readonly groups: readonly string[]; readonly schemaHash: string; readonly viewer: SessionViewer }
  | { readonly t: "rows"; readonly model: string; readonly rows: readonly WireRow[] }
  | { readonly t: "done"; readonly model: string }
  /** Load keys the bootstrap's eager-relation cascade delivered completely. */
  | { readonly t: "covered"; readonly covered: readonly LoadKey[] }
  | { readonly t: "actions"; readonly actions: readonly SyncAction[] }
  | { readonly t: "end"; readonly syncId?: string; readonly confirmed?: readonly string[]; readonly rejected?: readonly TransactionRejection[] }
  | { readonly t: "reset"; readonly reason: string }
  | { readonly t: "error"; readonly code: string; readonly message: string };

/** WebSocket messages. */
export type ClientMessage = ({ readonly t: "hello" } & Hello) | { readonly t: "transactions"; readonly transactions: readonly WireTransaction[] };
export type ServerMessage =
  /** First message on a WebSocket: who the server verified this connection as. */
  | { readonly t: "hello"; readonly viewer: SessionViewer }
  | { readonly t: "packet"; readonly packet: SyncPacket }
  | { readonly t: "error"; readonly code: string; readonly message: string };
