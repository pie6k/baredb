import type { SchemaManifest } from "@clientdb/schema";
import type { AccessPlan, SessionClaims } from "./access";
import type { SchemaCompatibility } from "./compatibility";

/**
 * Wire protocol v4, shared by every client implementation and the server (`spec/protocol.md`,
 * `spec/protocol.schema.json`). Rows travel as arrays in schema field order; operations are keyed by field
 * name so the server can validate every name it writes.
 */
export const PROTOCOL_VERSION = 4;

/**
 * Headers every HTTP request describes its client with. Each mirrors the WebSocket `hello` field of the same name:
 * `ClientDB-Protocol` (`protocol`), `ClientDB-Schema` (`schema`, the schema id), `ClientDB-Client-Id` (`clientId`) and
 * `ClientDB-Plan-Hash` (`planHash`, absent while the client has no plan).
 */
export const PROTOCOL_HEADER = "clientdb-protocol";
export const SCHEMA_HEADER = "clientdb-schema";
export const CLIENT_ID_HEADER = "clientdb-client-id";
export const PLAN_HASH_HEADER = "clientdb-plan-hash";

/** The headers an HTTP request describes its client with (see `PROTOCOL_HEADER`). */
export function clientHeaders(client: { readonly schema: string; readonly clientId?: string | null; readonly planHash?: string | null }): Record<string, string> {
  return {
    [PROTOCOL_HEADER]: String(PROTOCOL_VERSION),
    [SCHEMA_HEADER]: client.schema,
    ...(client.clientId ? { [CLIENT_ID_HEADER]: client.clientId } : {}),
    ...(client.planHash ? { [PLAN_HASH_HEADER]: client.planHash } : {}),
  };
}

/** Error codes of `{ type: "error" }` answers, with their HTTP status. A client treats a code it doesn't know as `ProtocolMismatch`. */
export const ERROR_STATUS = {
  BadRequest: 400,
  Unauthorized: 401,
  Forbidden: 403,
  NotAllowed: 403,
  NotFound: 404,
  ProtocolMismatch: 409,
  SchemaUnknown: 412,
  Internal: 500,
  Unavailable: 503,
  NotMigrated: 503,
} as const;

export type ErrorCode = keyof typeof ERROR_STATUS;

/** What a session may not do (`NotAllowed`): download more than its `load`, or `forceSync`. */
export type SessionPermission = "load" | "forceSync";

/** Every error, as an HTTP body or a WebSocket message. `permission` names what a `NotAllowed` error refused. */
export interface ErrorMessage {
  readonly type: "error";
  readonly code: ErrorCode;
  readonly message: string;
  readonly permission?: SessionPermission;
}

/**
 * WebSocket close codes: 4000 + the HTTP status of the same error, so a client decides by the code alone. 1001 and
 * 1011 are the standard codes for a server going away and a server error.
 */
export const CLOSE_CODES = {
  /** The server is shutting down: reconnect. */
  goingAway: 1001,
  /** The server failed: reconnect with backoff. */
  serverError: 1011,
  /** After `revalidate` or `reset`: start over as the message says, then reconnect. */
  startOver: 4205,
  /** The client's requests resolve another session than the socket's: reconnect. */
  sessionChanged: 4300,
  /** `Unauthorized`: reconnect with fresh credentials. */
  unauthorized: 4401,
  /** `NotAllowed`: stop. */
  notAllowed: 4403,
  /** `ProtocolMismatch`: stop; the app must reload. */
  protocolMismatch: 4409,
  /** `SchemaUnknown`: register the manifest (`POST …/schema`), then reconnect. */
  schemaUnknown: 4412,
} as const;

/** The server's limits, announced in `meta` and the WebSocket `hello`; clients split their requests by them. */
export interface Limits {
  /** The most load keys one `POST …/partial` takes. */
  readonly loads: number;
  /** The most ids one `POST …/force-sync` takes. */
  readonly forceSyncIds: number;
  /** The largest request body or WebSocket message, in bytes. */
  readonly bodyBytes: number;
}

export const PARTIAL_MAX_LOADS = 1000;

/** Body of `POST …/schema`: the manifest of a schema id the server answered `SchemaUnknown` for. */
export interface SchemaRegistration {
  readonly models: SchemaManifest;
}

/** The schema the server serves and how the client's compares (`meta`, the WebSocket `hello`). */
export interface SchemaState {
  /** The server's schema id. */
  readonly schema: string;
  readonly compatibility: SchemaCompatibility;
}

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
  readonly baseSyncId?: string;
}

/**
 * A row as bootstrapped and stored: `[...fields, stamp]`, followed by the names of its hidden restricted fields when
 * it has any. `stamp` is the log position of the action that carried the row, or the head a load read it at.
 */
export type WireRow = readonly unknown[];

export type SyncAction =
  /**
   * The row as the viewer reads it (schema field order) at `stamp`. `hidden` names the restricted fields the viewer
   * can't read: null on the wire, `undefined` on the client.
   */
  | {
      readonly type: "upsert";
      readonly model: string;
      readonly id: string;
      readonly stamp: number;
      readonly row: readonly unknown[];
      readonly hidden?: readonly string[];
    }
  /** The row is gone for this viewer (deleted, or out of its reach) as of `stamp`. */
  | { readonly type: "delete"; readonly model: string; readonly id: string; readonly stamp: number }
  /** The viewer's tokens changed. */
  | { readonly type: "tokens"; readonly add: readonly string[]; readonly remove: readonly string[] }
  /**
   * Rows of these models changed in bulk (or, `lazyOnly`, may have become readable or unreadable through a parent):
   * revalidate what is held of them.
   */
  | { readonly type: "invalidate"; readonly models: readonly string[]; readonly lazyOnly?: boolean }
  /** The access plan changed to `hash`: stop pulling and revalidate everything under the new plan. */
  | { readonly type: "plan"; readonly hash: string };

/** `ReadOnly`: the session may not write (a read-only route or session, or an anonymous one); nothing was applied. */
export type RejectionCode = "Forbidden" | "AccessLost" | "Conflict" | "Validation" | "SchemaOutdated" | "NotFound" | "ReadOnly" | "Stale";

export interface TransactionRejection {
  readonly clientTransactionId: string;
  readonly code: RejectionCode;
  readonly message: string;
}

export interface SyncPacket {
  /** The position the stream reached with this packet. */
  readonly syncId: string | null;
  readonly actions: readonly SyncAction[];
  readonly confirmed?: readonly string[];
  readonly rejected?: readonly TransactionRejection[];
  /** The access plan, when a `plan` action announced one the client doesn't have. */
  readonly plan?: AccessPlan;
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

/** Where a client resumes its stream: in `POST …/pull` and the WebSocket `hello`. */
export interface StreamStart {
  /** Last applied sync id; null for a client that needs a bootstrap. */
  readonly sinceSyncId: string | null;
  /** The viewer's tokens as of `sinceSyncId`. */
  readonly knownTokens: readonly string[];
  /** Other client ids whose transactions this connection carries (multi-tab). */
  readonly clientIds?: readonly string[];
  /** The client's load mode (absent: `"schema"`): what the session must allow. */
  readonly load?: LoadMode;
  /**
   * The addresses whose row changes the client wants (see `spec/protocol.md`, "Interest"): `model:id`,
   * `model.field=value`, `model:*`. Without it, the server sends every row change the viewer may read.
   */
  readonly interest?: readonly string[];
}

/**
 * Changes of `addresses` the stream filtered out after `sinceStamp` (a lazy answer read behind the stream): the server
 * walks the log from `sinceStamp` with the client's `tokens` as of then and returns what those addresses received.
 */
export interface Replay {
  readonly id: string;
  readonly addresses: readonly string[];
  readonly sinceStamp: number;
  readonly tokens: readonly string[];
}

/** An interest set as a change of the set whose hash is `baseHash`. */
export interface InterestChange {
  readonly baseHash: string;
  readonly add: readonly string[];
  readonly remove: readonly string[];
}

/** A replay's answer, through the stream position `stamp`; `actions` null: the log was pruned past `sinceStamp` (revalidate). */
export interface ReplayResult {
  readonly id: string;
  readonly stamp: number;
  readonly actions: readonly SyncAction[] | null;
}

/** Body of `POST …/pull`. */
export interface PullRequest extends StreamStart {
  readonly sinceSyncId: string;
  /**
   * `interestHash` of the interest the pull asks with. With it, `interest` may be left out (the server has the set
   * from an earlier pull of this client) or sent as `interestChange` against an earlier set's hash. A server that
   * doesn't have that set answers only `interestUnknown`, and the client sends the whole set.
   */
  readonly interestHash?: string;
  readonly interestChange?: InterestChange;
  /** Replays to answer through the pull's position. */
  readonly replays?: readonly Replay[];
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
  /**
   * The session's claims, by name: `true` for a yes-or-no claim, a value, or a list of values. Claims the session
   * callback didn't set are absent.
   */
  readonly claims: SessionClaims;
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

/**
 * Rows read at one position: `upsert` actions with `stamp` (the head at the read), every load key they complete, the
 * viewer's tokens at the read and the access plan it was computed under.
 */
export interface LoadResult {
  readonly actions: readonly SyncAction[];
  readonly covered: readonly LoadKey[];
  readonly stamp: number;
  readonly tokens: readonly string[];
  readonly planHash: string;
  /** Sent unless the request's `ClientDB-Plan-Hash` names the plan. */
  readonly plan?: AccessPlan;
}

/**
 * One part of a `POST …/revalidate`: the rows of a load key (`field: null`: a whole model), rows by id, or, among the
 * rows of `models`, those a token grants (`token`) or those below a row through foreign keys (`subtree`). A token item
 * with `heldBefore` (the client's tokens before it gained `token`) returns only what the client doesn't hold yet: rows
 * and restricted fields unreadable with the tokens it held that the viewer still has.
 */
export type RevalidateItem =
  | { readonly key: LoadKey }
  | { readonly ids: { readonly model: string; readonly ids: readonly string[] } }
  | { readonly token: string; readonly models: readonly string[]; readonly heldBefore?: readonly string[] }
  | { readonly subtree: { readonly model: string; readonly id: string }; readonly models: readonly string[] };

/**
 * Body of `POST …/revalidate`. `digests`, by item index, are the client's digests (`rowsDigest`) of the
 * server-confirmed rows it holds in that item: an item whose rows still hash the same is answered `same`.
 */
export interface RevalidateRequest {
  readonly items: readonly RevalidateItem[];
  readonly digests?: Readonly<Record<string, string>>;
}

/** An item's rows (`upsert` actions, required parents included); for `ids`, the requested ids it doesn't return. */
export type RevalidateAnswer = { readonly same: true } | { readonly actions: readonly SyncAction[]; readonly removed?: readonly string[] };

/** Answer to `POST …/revalidate`: every item read at `stamp`, with the viewer's tokens recomputed before reading. */
export interface RevalidateResult {
  readonly stamp: number;
  /** The position at `stamp`: where a client that revalidated everything resumes its stream. */
  readonly syncId: string;
  readonly tokens: readonly string[];
  readonly planHash: string;
  /** Sent unless the request's `ClientDB-Plan-Hash` names the plan. */
  readonly plan?: AccessPlan;
  readonly items: readonly RevalidateAnswer[];
  /** Load keys the eager-relation cascades of the answers delivered completely (absent: none). */
  readonly covered?: readonly LoadKey[];
}

export type WhereOperator = "is" | "in" | "gt" | "gte" | "lt" | "lte" | "contains" | "startsWith" | "endsWith";

/** One condition of a `where`: `field op value`. `mode: "insensitive"` only goes with the text operators. */
export interface QueryCondition {
  readonly field: string;
  readonly op: WhereOperator;
  readonly value: unknown;
  readonly mode?: "insensitive";
}

/** Alternatives of a `where`: at least one of the lists holds (each list: all of its conditions). */
export interface QueryAlternatives {
  readonly or: readonly (readonly QueryCondition[])[];
}

/** One clause of a `where`: a condition, or alternatives. A `where` holds when every clause does. */
export type QueryClause = QueryCondition | QueryAlternatives;

export type QueryOrder = readonly [field: string, direction: "asc" | "desc"];

/** A position in a query's order: the order field's value (null without `orderBy`) and the id of the last row of a page. */
export interface QueryCursor {
  readonly value: unknown;
  readonly id: string;
}

/** Body of `POST …/query`: one page of the rows of `model` matching every condition, in order. */
export interface QueryRequest {
  readonly model: string;
  readonly where: readonly QueryClause[];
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

/** Body of `POST …/force-sync`: rows of one model to read again from the database (at most `FORCE_SYNC_MAX_IDS`). */
export interface ForceSyncRequest {
  readonly model: string;
  readonly ids: readonly string[];
}

export const FORCE_SYNC_MAX_IDS = 100;

/**
 * Answer to `POST …/force-sync`: the requested rows and their eager-relation cascade as the viewer reads them now (a
 * `LoadResult`), and the requested ids it doesn't return: missing and hidden rows alike.
 */
export interface ForceSyncResult extends LoadResult {
  readonly missing: readonly string[];
}

/** Body of `POST …/partial`: the load keys a client read in one tick (at most `Limits.loads`). */
export interface PartialRequest {
  readonly loads: readonly LoadKey[];
}

/** The server's state a client checks itself against (`meta`, the WebSocket `hello`). */
export type ServerState = SchemaState & SessionState & { readonly limits: Limits };

/** The `meta` line of a bootstrap or pull: where the stream starts, the viewer's tokens and the access plan. */
export type MetaMessage = {
  readonly type: "meta";
  readonly syncId: string;
  /** The viewer's tokens; absent in a pull's meta (changes reach the client as `tokens` actions). */
  readonly tokens?: readonly string[];
  readonly planHash: string;
  /** Sent unless `ClientDB-Plan-Hash` names the plan. */
  readonly plan?: AccessPlan;
} & ServerState;

/** NDJSON lines of `GET …/bootstrap` and `POST …/pull`. */
export type StreamMessage =
  | MetaMessage
  | { readonly type: "rows"; readonly model: string; readonly rows: readonly WireRow[] }
  | { readonly type: "done"; readonly model: string }
  /** Load keys the bootstrap's eager-relation cascade delivered completely. */
  | { readonly type: "covered"; readonly covered: readonly LoadKey[] }
  | { readonly type: "actions"; readonly actions: readonly SyncAction[] }
  | ({ readonly type: "replay" } & ReplayResult)
  | { readonly type: "end"; readonly syncId?: string; readonly confirmed?: readonly string[]; readonly rejected?: readonly TransactionRejection[] }
  /** The server can't catch the client up from `sinceSyncId` (pruned past it): revalidate everything, then pull from the answer. */
  | { readonly type: "revalidate"; readonly reason: string }
  /** The server never issued `sinceSyncId` (restored from a backup): load afresh. */
  | { readonly type: "reset"; readonly reason: string }
  /** The pull named its interest by a hash the server doesn't have: nothing was applied; pull again with the whole set. */
  | { readonly type: "interestUnknown" }
  | ErrorMessage;

/** WebSocket messages. */
export type ClientMessage =
  /** The client, as HTTP requests describe it in headers (see `PROTOCOL_HEADER`), and where its stream resumes. */
  | ({ readonly type: "hello"; readonly protocol: number; readonly schema: string; readonly clientId: string; readonly planHash: string | null } & StreamStart)
  | { readonly type: "transactions"; readonly transactions: readonly WireTransaction[] }
  /** A renewed sync token for a connection opened with one (before the current one expires). */
  | { readonly type: "token"; readonly token: string }
  /** A barrier: the server answers `synced` with the same id once everything committed before it is delivered. */
  | { readonly type: "sync"; readonly id: string }
  /**
   * More addresses the client wants changes of from now on; `replay`, when the answer that brought them was read
   * behind the stream, asks for what they received in between (answered with `replay`).
   */
  | { readonly type: "interest"; readonly add: readonly string[]; readonly replay?: Replay };
export type ServerMessage =
  /** First message on a WebSocket: the session the server verified this connection as, and the schema it serves. */
  | ({ readonly type: "hello" } & ServerState)
  /** The session changed on a periodic check or a token renewal (claims, read-only). */
  | ({ readonly type: "session" } & SessionState)
  | { readonly type: "packet"; readonly packet: SyncPacket }
  | ({ readonly type: "replay" } & ReplayResult)
  /** Answers the client's `sync` barrier: every packet it needed came before this message; the stream is at `syncId`. */
  | { readonly type: "synced"; readonly id: string; readonly syncId: string | null }
  /** Answers a `hello` the server can't catch up from `sinceSyncId` (pruned), then closes the socket (4205): revalidate, then reconnect from the answer. */
  | { readonly type: "revalidate"; readonly reason: string }
  /**
   * Answers a `hello` whose `sinceSyncId` the server never issued (restored from a backup), then closes the socket (4205): the
   * client loads afresh, keeping its outbox, and reconnects.
   */
  | { readonly type: "reset"; readonly reason: string }
  | ErrorMessage;

/** A position's stamp: the sequence number of `"<sequence>-<nonce>"` (`"0"`: 0). */
export function positionStamp(position: string | null): number {
  if (position === null) return 0;
  const dash = position.indexOf("-");
  const stamp = Number(dash === -1 ? position : position.slice(0, dash));
  return Number.isFinite(stamp) ? stamp : 0;
}

const ACTION_TYPES: ReadonlySet<string> = new Set<SyncAction["type"]>(["upsert", "delete", "tokens", "invalidate", "plan"]);

/** Whether this implementation knows the action's type. A client drops an action it doesn't know and revalidates everything. */
export function isKnownAction(action: { readonly type: string }): action is SyncAction {
  return ACTION_TYPES.has(action.type);
}

/** Whether `code` is an error code of this protocol version (others are treated as `ProtocolMismatch`). */
export function isErrorCode(code: unknown): code is ErrorCode {
  return typeof code === "string" && Object.hasOwn(ERROR_STATUS, code);
}
