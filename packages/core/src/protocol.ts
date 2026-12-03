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
  | { readonly type: "restore"; readonly rows: readonly { readonly model: string; readonly data: RowData }[] };

export interface WireTransaction {
  readonly clientId: string;
  readonly clientTransactionId: string;
  readonly operations: readonly Operation[];
  /**
   * The sync id the sender had when it first sent the transaction (absent until then). The server applied it, if
   * ever, at that position or later, so once it no longer keeps the transaction's id it can tell a resend it may
   * have applied (refused as `Stale`) from one it never saw.
   */
  readonly base?: string;
}

/**
 * A row as stored and bootstrapped: `[...fields, revision, groups]`, followed by its `FieldGroups` when the
 * model has restricted fields.
 */
export type WireRow = readonly unknown[];

/**
 * The restricted fields of a row the viewer reads, each with the groups through which it does. A restricted
 * field missing here is hidden: its slot in the row is null on the wire and `undefined` on the client.
 */
export type FieldGroups = Readonly<Record<string, readonly string[]>>;

export type SyncAction =
  /**
   * Full row (schema field order), its revision and the groups through which the viewer sees it. `fieldGroups`
   * comes with every row of a model with restricted fields.
   */
  | {
      readonly type: "upsert";
      readonly model: string;
      readonly id: string;
      readonly revision: number;
      readonly row: readonly unknown[];
      readonly groups?: readonly string[];
      readonly fieldGroups?: FieldGroups;
    }
  /**
   * `moved`: the row still exists but left the viewer's groups (move-out); only that row is evicted.
   * Otherwise it was deleted on the server, and rows that reference it with `onDelete: "cascade"` go with it.
   */
  | { readonly type: "delete"; readonly model: string; readonly id: string; readonly revision: number; readonly moved?: boolean }
  /** Bulk change on the server: re-fetch every visible row of the model and drop rows no longer present. */
  | { readonly type: "invalidate"; readonly model: string }
  /** Group membership change for the viewer (permission deltas). */
  | { readonly type: "groups"; readonly add: readonly string[]; readonly remove: readonly string[] };

/** `ReadOnly`: the session may not write (a read-only route or session, or an anonymous one); nothing was applied. */
export type RejectionCode = "Forbidden" | "AccessLost" | "Conflict" | "Validation" | "SchemaOutdated" | "NotFound" | "ReadOnly" | "Stale";

export interface TransactionRejection {
  readonly clientTransactionId: string;
  readonly code: RejectionCode;
  readonly message: string;
}

export interface SyncPacket {
  readonly syncId: string | null;
  readonly actions: readonly SyncAction[];
  /**
   * Load keys the packet delivers completely: the eager-relation cascade under the rows of newly granted
   * groups. Marked covered after the packet's `groups` actions, before its other actions.
   */
  readonly covered?: readonly LoadKey[];
  readonly confirmed?: readonly string[];
  readonly rejected?: readonly TransactionRejection[];
}

/**
 * How much a client downloads up front, and the most a session lets its client download (`SyncSession.load`):
 * - `"lazy"`: nothing at startup; rows arrive by id, unique field, relation or server query.
 * - `"schema"`: the schema's eager models at startup, and any model whole when read.
 * - `"all"`: every model the session can read, at startup.
 */
export type LoadMode = "lazy" | "schema" | "all";

/** Whether a client loading as `requested` stays within what a session allowing `allowed` may download. */
export function loadAllowed(requested: LoadMode, allowed: LoadMode): boolean {
  const order: readonly LoadMode[] = ["lazy", "schema", "all"];
  return order.indexOf(requested) <= order.indexOf(allowed);
}

/** A Bloom filter of interest keys (`spec/protocol.md`, "Interest"): `bits` base64, `hashes` hash functions. */
export interface InterestFilter {
  readonly bits: string;
  readonly hashes: number;
}

/**
 * The rows of lazy models a client keeps: the server sends row changes of `models` only for rows matching `filter`.
 * `from`: rows loaded since the client last sent its interest were read at this position, earlier than `since` may
 * be; the server also delivers their changes after it.
 */
export interface Interest {
  readonly models: readonly string[];
  readonly filter: InterestFilter;
  readonly from?: string;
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
  /** The client's load mode (absent: `"schema"`): which rows newly granted groups bring, and what the session must allow. */
  readonly load?: LoadMode;
  /** Without it, the server sends every row change the session may read. */
  readonly interest?: Interest;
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

/** The session the server verified, as clients see it (`meta`, WebSocket `hello` and `session`). */
export interface SessionState {
  readonly viewer: SessionViewer;
  /** Names of the claims granted to the session, sorted. */
  readonly claims: readonly string[];
  /** The server refuses the session's writes (`ReadOnly`); anonymous sessions are always read-only. */
  readonly readOnly: boolean;
}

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
  /** The log position the rows were read at (a client sends it back as `Interest.from`). */
  readonly syncId?: string;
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

/** Body of `POST …/force-sync`: rows of one model to check against the database (at most `FORCE_SYNC_MAX_IDS`). */
export interface ForceSyncRequest {
  readonly model: string;
  readonly ids: readonly string[];
}

export const FORCE_SYNC_MAX_IDS = 100;

/**
 * Answer to `POST …/force-sync`: the requested rows and their eager-relation cascade as the viewer reads them after
 * the repair (a `LoadResult`), the rows among them the server found out of date, and the requested ids it doesn't
 * hold: missing and hidden rows alike.
 */
export interface ForceSyncResult extends LoadResult {
  readonly repaired: readonly { readonly model: string; readonly id: string }[];
  readonly missing: readonly string[];
}

/** What a session may not do (`NotAllowed`): download more than its `load`, or `forceSync`. */
export type SessionPermission = "load" | "forceSync";

/** NDJSON lines of `GET …/bootstrap` and `POST …/pull`. */
export type StreamMessage =
  | ({ readonly t: "meta"; readonly protocol: number; readonly syncId: string; readonly groups: readonly string[]; readonly schemaHash: string } & SessionState)
  | { readonly t: "rows"; readonly model: string; readonly rows: readonly WireRow[] }
  | { readonly t: "done"; readonly model: string }
  /** Load keys the bootstrap's eager-relation cascade delivered completely. */
  | { readonly t: "covered"; readonly covered: readonly LoadKey[] }
  /** A pull's actions; the first chunk carries `covered` (see `SyncPacket.covered`). */
  | { readonly t: "actions"; readonly actions: readonly SyncAction[]; readonly covered?: readonly LoadKey[] }
  | { readonly t: "end"; readonly syncId?: string; readonly confirmed?: readonly string[]; readonly rejected?: readonly TransactionRejection[] }
  | { readonly t: "reset"; readonly reason: string }
  /** `permission` names what a `NotAllowed` error refused. */
  | { readonly t: "error"; readonly code: string; readonly message: string; readonly permission?: SessionPermission };

/** WebSocket messages. */
export type ClientMessage =
  | ({ readonly t: "hello" } & Hello)
  | { readonly t: "transactions"; readonly transactions: readonly WireTransaction[] }
  /** A renewed sync token for a connection opened with one (before the current one expires). */
  | { readonly t: "token"; readonly token: string }
  /** A barrier: the server answers `synced` with the same id once everything committed before it is delivered. */
  | { readonly t: "sync"; readonly id: string }
  /** The connection's new interest; the server answers `interest` with the same id once packets follow it. */
  | { readonly t: "interest"; readonly id: string; readonly interest: Interest };
export type ServerMessage =
  /** First message on a WebSocket: the session the server verified this connection as. */
  | ({ readonly t: "hello" } & SessionState)
  /** The session changed on a periodic check or a token renewal (claims, read-only). */
  | ({ readonly t: "session" } & SessionState)
  | { readonly t: "packet"; readonly packet: SyncPacket }
  /** Answers the client's `sync` barrier: every packet it needed came before this message. */
  | { readonly t: "synced"; readonly id: string }
  /** Answers the client's `interest`: the packets after it follow the new interest (catch-up for `from` included). */
  | { readonly t: "interest"; readonly id: string }
  /**
   * Answers a `hello` the server can't catch up (it pruned its log past `since`, or `since` is ahead of it), then
   * closes the socket: the client loads afresh, keeping its outbox, and reconnects.
   */
  | { readonly t: "reset"; readonly reason: string }
  /** `permission` names what a `NotAllowed` error refused. */
  | { readonly t: "error"; readonly code: string; readonly message: string; readonly permission?: SessionPermission };
