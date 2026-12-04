import { hashString, resolveDefault, schemaIdOf, stableStringify, storageOf, type AnySchema, type ModelMeta, type SchemaManifest } from "@clientdb/schema";
import {
  Digest,
  FORCE_SYNC_MAX_IDS,
  PARTIAL_MAX_LOADS,
  assertFieldValue,
  schemaCompatibility,
  sharedModels,
  canonicalRow,
  claimToken,
  claimTokens,
  clauseConditions,
  isOrderable,
  isWritableValue,
  loadAllowed,
  sessionTokens,
  validateClause,
  type AccessPlan,
  type Cond,
  type ForceSyncRequest,
  type ForceSyncResult,
  type LoadKey,
  type LoadMode,
  type Limits,
  type LoadResult,
  type MetaMessage,
  type Operation,
  type QueryClause,
  type QueryRequest,
  type QueryResult,
  type RejectionCode,
  type Replay,
  type ReplayResult,
  type RevalidateAnswer,
  type RevalidateItem,
  type RevalidateRequest,
  type ServerState,
  type RevalidateResult,
  type SchemaState,
  type SessionClaims,
  type SessionPermission,
  type SessionState,
  type SyncAction,
  type SyncPacket,
  type TransactionRejection,
  type WireRow,
  type WireTransaction,
} from "@clientdb/core";
import { Reader, wireRow, wireValues, type EagerChild, type ReadRow } from "./loader";
import { DEFAULT_TENANT, type Session } from "./auth";
import type { TableQuery } from "./pg/query";
import type { Pool, PoolClient } from "pg";
import { WriteList, type CommitHelpers, type SqlExecutor, type TransactionRunner, type WriteRecord, type Writes } from "./commit";
import { TransactionRejected, type EngineMessages, type RefusedOperation } from "./messages";
import { RuleInterpreter, type RowObject } from "./permissions/interpret";
import { branchLabels, type ModelUpdateGroup, type Permissions } from "./permissions/ir";
import { unprovenRelations } from "./permissions/readability";
import { compilePlan, heldToken, heldTokens, isQualified, viewerTokens, type CompiledAccess } from "./permissions/plan";
import { isTokenAtom, PredicateCompiler } from "./permissions/sql";
import type { SnapshotChunk, SnapshotStore } from "./snapshots";
import { PgAccess } from "./pg/access";
import { captureSpecs, type CaptureSpec, type SetupInput } from "./pg/setup";
import { ExternalTables, NativeTables, type Queryable, type Tables } from "./pg/tables";
import { isPool, looksPooled, openDatabase } from "./database";
import { FanoutIndex } from "./fanout";
import { RecentLog } from "./recentLog";
import { applyClaims, deliver, qualifiedByToken, type Delivered, type StreamState } from "./delivery";
import { drain, formatPosition, notifyFollowers, parsePosition, type DrainContext, type LogAction, type LogEntry } from "./drain";
import pg from "pg";
import { parseRetention, pruneLog, pruneTransactions, purgeArchived, type PruneResult, type Retention, type RetentionOptions } from "./retention";

export { formatPosition, parsePosition, type LogAction, type LogEntry } from "./drain";

/**
 * The server never issued the client's position (`since`): its log no longer holds it (restored from a backup). The
 * client loads afresh, keeping its unsent changes.
 */
export class ResetRequired extends Error {
  constructor(readonly reason: string) {
    super(reason);
    this.name = "ResetRequired";
  }
}

/**
 * The server can't catch the client up from its position: it pruned the log past it (`retention.log`). The client
 * revalidates what it holds and continues from the answer.
 */
export class RevalidateRequired extends Error {
  constructor(readonly reason: string) {
    super(reason);
    this.name = "RevalidateRequired";
  }
}

/**
 * The database failed in a way that says nothing about the request (a lost connection, a shutdown, a timeout,
 * contention that outlasted the retries): nothing was refused, the client retries (HTTP 503).
 */
export class Unavailable extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "Unavailable";
  }
}

/** SQLSTATE classes and codes, and Node socket errors, after which retrying the same request can succeed. */
const TRANSIENT_CLASSES = ["08", "53", "57P"];
const TRANSIENT_CODES = new Set(["40001", "40P01", "55P03", "57014", "ECONNRESET", "ECONNREFUSED", "ETIMEDOUT", "EPIPE", "EHOSTUNREACH", "ENOTFOUND", "EAI_AGAIN"]);

/** Whether a database error is transient: see `Unavailable`. */
export function isTransient(error: unknown): boolean {
  if (error instanceof Unavailable) return true;
  if (!(error instanceof Error)) return false;
  const code = (error as { code?: unknown }).code;
  if (typeof code === "string") return TRANSIENT_CODES.has(code) || TRANSIENT_CLASSES.some((prefix) => code.startsWith(prefix));
  // node-postgres reports a dropped connection and a pool checkout timeout without a code.
  return /Connection terminated|not queryable|timeout exceeded when trying to connect/.test(error.message);
}

/**
 * A request outside the rules (`Forbidden`, HTTP 403: a server query outside the model's `query` rules) or
 * malformed (`BadRequest`, HTTP 400: a bad query, revalidation or `forceSync` request).
 */
export class RequestError extends Error {
  constructor(
    readonly code: "Forbidden" | "BadRequest",
    message: string,
  ) {
    super(message);
    this.name = "RequestError";
  }
}

/**
 * The session may not do what the client asked (HTTP 403 `NotAllowed`): download more than its `load` allows, or
 * `forceSync` without `forceSync: true`. The session callback decides both, on every request.
 */
export class NotAllowedError extends Error {
  constructor(
    readonly permission: SessionPermission,
    message: string,
  ) {
    super(message);
    this.name = "NotAllowedError";
  }
}

/** Why a session allowing less refuses a client loading as `requested` (`SyncSession.load`), or null. */
export function loadRefusal(session: Session, requested: LoadMode): NotAllowedError | null {
  if (loadAllowed(requested, session.load)) return null;
  const hint = session.load === "lazy" ? 'create the client with load: "lazy"' : 'create the client without load: "all"';
  return new NotAllowedError("load", `this session may download at most load: "${session.load}", not "${requested}": ${hint}, or allow more in session()`);
}

/** Throws `loadRefusal`. */
export function assertLoadAllowed(session: Session, requested: LoadMode): void {
  const refusal = loadRefusal(session, requested);
  if (refusal) throw refusal;
}

export type PullMessage =
  | MetaMessage
  | { readonly type: "actions"; readonly actions: readonly SyncAction[] }
  | ({ readonly type: "replay" } & ReplayResult)
  | { readonly type: "end"; readonly syncId: string; readonly confirmed: readonly string[]; readonly rejected: readonly TransactionRejection[] }
  | { readonly type: "revalidate"; readonly reason: string }
  | { readonly type: "reset"; readonly reason: string };

export interface PushResult {
  readonly clientTransactionId: string;
  readonly status: "ok" | "duplicate" | "rejected";
  readonly rejection?: TransactionRejection;
}

export type BootstrapMessage =
  | MetaMessage
  /** Rows as `[...values, stamp]` in schema field order, then the hidden restricted fields' names when there are any. */
  | { readonly type: "rows"; readonly model: string; readonly rows: readonly WireRow[] }
  | { readonly type: "done"; readonly model: string }
  /** Load keys the eager-relation cascade of the bootstrap delivered completely. */
  | { readonly type: "covered"; readonly covered: readonly LoadKey[] }
  | { readonly type: "end" };

/** Options of a read (`partialMany`, `query`, `revalidate`, `forceSync`). */
export interface ReadOptions {
  /** Drain pending changes first, so the read covers them. Default true. */
  readonly sequenceInline?: boolean;
  /** The plan the client has (`ClientDB-Plan-Hash`): the answer carries the plan unless it names the server's. */
  readonly planHash?: string | null;
}

/** The largest request body and WebSocket message by default (`bodyLimit`), in bytes. */
export const DEFAULT_BODY_LIMIT = 16 * 1024 * 1024;

export interface BootstrapOptions {
  /** Only these of the models the load mode sends (a client refetching models whose hash changed). */
  readonly models?: readonly string[];
  /** The client's manifest (see `ConnectOptions.manifest`): models whose hash differs from the server's aren't sent. */
  readonly manifest?: SchemaManifest;
  /**
   * `"lazy"`: no rows, only `meta` and `end` (a client that loads every model lazily). `"all"`: every model the
   * session can read. Default `"schema"`: the eager models. Refused (`NotAllowedError`) beyond the session's `load`.
   */
  readonly load?: LoadMode;
  readonly batchSize?: number;
  /** Drain pending changes first, so the snapshot's position covers them. Default true. */
  readonly sequenceInline?: boolean;
  /** The plan the client has: `meta` carries the plan unless it names the server's. */
  readonly planHash?: string | null;
  /** The server's body limit, announced in `meta` (`limits.bodyBytes`). */
  readonly bodyLimit?: number;
}

/** A refused write: who tried what, and why. No row data, so it is safe to log. */
export interface WriteRejectedEvent {
  readonly session: Session;
  readonly code: RejectionCode;
  /** The model and operation that were refused (for a whole-transaction refusal such as `ReadOnly`, its first operation). */
  readonly model: string | null;
  readonly operation: Operation["type"] | null;
  /** The `$.anyOf` labels of the rule that refused it, none of which held. */
  readonly failedBranches: readonly string[];
}

/**
 * A session lost tokens: rows it could read only through them leave its devices. `"claim"`: the session callback
 * no longer grants a claim; `"rules"`: a write changed what the viewer's rules give them.
 */
export interface AccessRemovedEvent {
  readonly session: Session;
  readonly tokens: readonly string[];
  readonly reason: "claim" | "rules";
}

/** Observability hooks (`createEngine({ hooks })`). They receive who did what and the outcome, never row data. */
export interface EngineHooks {
  readonly onWriteRejected?: (event: WriteRejectedEvent) => void | Promise<void>;
  readonly onAccessRemoved?: (event: AccessRemovedEvent) => void | Promise<void>;
}

export interface EngineOptions<S extends AnySchema = AnySchema, T = PoolClient> {
  /** The rules, from `definePermissions`; the engine's schema is the one passed to `definePermissions(schema, …)`. */
  readonly permissions: Permissions<S>;
  /** Optional: when given, it must be the permissions' schema. */
  readonly schema?: S;
  /**
   * The database: a Postgres URL or a `pg.Pool`. Default: `DATABASE_URL` (the engine logs once that it used
   * it). With a URL, the engine owns the pool (`close()` ends it) and, in development, reuses one engine
   * across hot reloads.
   */
  readonly database?: string | Pool;
  /**
   * A direct (non-pooled) connection for `migrate()`, which holds a session-level lock. Default:
   * `DIRECT_URL` (Prisma's convention), else `database` unless that looks like a transaction pooler.
   */
  readonly directUrl?: string;
  /** Captured changes one drain step takes (default 500). */
  readonly batchSize?: number;
  /**
   * Where model rows live. Default: the tables the schema maps to (`fromPrisma` maps onto Prisma's tables),
   * otherwise engine-owned tables. Pass `new NativeTables(schema)` to force engine-owned tables.
   */
  readonly tables?: Tables;
  /**
   * `"auto"` (default): the engine brings schema `clientdb` and the capture triggers up to date on first use.
   * `"verify"`: it only checks them and refuses to serve until `clientdb setup` (or `engine.setup()`) ran.
   */
  readonly setup?: "auto" | "verify";
  /**
   * Defense in depth: Postgres row-level security on model tables so a query can only touch the tenant
   * set for its transaction (`clientdb.tenant`). Run the engine as a non-superuser role (superusers bypass RLS).
   */
  readonly rowLevelSecurity?: boolean;
  /** A statement changing more rows than this (per table) logs one invalidation instead of per-row actions (default 1,000). */
  readonly bulkRows?: number;
  /** Migrations applied by `migrate()`. */
  readonly migrations?: readonly import("./migrations").Migration[];
  /**
   * At most this many rows per load come through `eager: true` relations (default 5,000). Load keys a cut
   * cascade didn't deliver completely stay partial on the client, which loads them when they are read.
   */
  readonly cascadeRowLimit?: number;
  /**
   * Caches bootstrap rows in chunks per (model, token), shared by every viewer holding the token and read again once a
   * logged change names the token. Serves models whose read terms each name one token and compare nothing with the
   * viewer, without restricted fields; other models are read directly.
   */
  readonly snapshotStore?: SnapshotStore;
  /**
   * Warn (once per viewer) when one bootstrap sends more rows than this (default 20,000); `false` turns
   * the warning off.
   */
  readonly bootstrapRowWarning?: number | false;
  /** Called on refused writes and removed access, with no row data (safe to log). */
  readonly hooks?: EngineHooks;
  /**
   * Opens the transaction clients' changes are written in, so they commit with your own server logic, written with your
   * own ORM: `prismaTransaction(prisma)` from `@clientdb/prisma`. Default: a transaction on the engine's own pool, whose
   * `pg` client `beforeCommit` gets as `$.transaction`.
   */
  readonly transaction?: TransactionRunner<T>;
  /**
   * Called with every row a client transaction wrote, after the rules accepted it and before it commits, in the same
   * transaction. Write with `$.transaction` (your ORM) or `$.sql`: those writes commit with the client's and sync like
   * any other. Throwing refuses the whole transaction, and nothing of it commits. It keeps the transaction open while it
   * runs: other writes to the same rows wait for it, and the change reaches devices only after it commits, so keep it
   * fast. Not called for `systemWrite`.
   */
  beforeCommit?(writes: Writes<S>, $: CommitHelpers<T>): void | Promise<void>;
  /**
   * What devices are told when the server refuses their change, in your words: duplicates by model and unique key,
   * rule refusals by model and operation, and fallbacks by code (see `defineMessages`). Messages `validate` returns and
   * `TransactionRejected` carries are sent as they are.
   */
  readonly messages?: EngineMessages<S>;
  /**
   * How long the sync log, applied transaction ids and archived rows are kept, e.g. `{ log: "30d", archived: "90d" }`
   * (default: the log 30 days, archived rows forever). `start()` applies it hourly; `engine.prune()` on demand.
   */
  readonly retention?: RetentionOptions;
  /**
   * How many of the newest published log entries to keep in memory (default 50,000), so catch-ups of recent
   * positions (polls, reconnects) don't read the log table. 0 turns it off.
   */
  readonly recentLogActions?: number;
  /** Test hook: observe every packet delivered to every connection. */
  readonly onDeliver?: (connection: Connection, packet: SyncPacket) => void;
}

class Rejection extends Error {
  constructor(
    readonly code: TransactionRejection["code"],
    message: string,
    readonly failedBranches: readonly string[] = [],
  ) {
    super(message);
  }
}

/**
 * One string per token for all connections: a viewer holds hundreds (a teammate rule names each teammate), and each
 * connection's copies came from its own parse. Forgotten in bulk when it grows past a bound.
 */
const internedTokens = new Map<string, string>();
const INTERNED_TOKENS = 1_000_000;

function internToken(token: string): string {
  const known = internedTokens.get(token);
  if (known !== undefined) return known;
  if (internedTokens.size >= INTERNED_TOKENS) internedTokens.clear();
  internedTokens.set(token, token);
  return token;
}

const TOKEN_CACHE_SIZE = 100_000;

/** Why a client can't resume from `since` (see `resumeProblem`), from the head, the oldest logged position and `since`'s nonce. */
function resumeProblemOf(since: { position: number; nonce: string } | null, head: number, oldest: number | null, sinceNonce: string | null): { kind: "reset" | "revalidate"; reason: string } | null {
  if (since === null) return { kind: "reset", reason: "the client's position is not one this server issued" };
  if (since.position > head) return { kind: "reset", reason: "the client is ahead of the server log (restored from a backup?)" };
  const pruned = { kind: "revalidate" as const, reason: "the server pruned its log past the client's position (retention.log)" };
  if (since.position === 0) return oldest === null || oldest === 1 ? null : pruned;
  if (oldest === null || since.position < oldest) return pruned;
  return sinceNonce === since.nonce ? null : { kind: "reset", reason: "the server log no longer holds the client's position (restored from a backup?)" };
}

const DRAIN_LOCK = "hashtext('clientdb_drain')";
/** The most models a registered manifest (`POST …/schema`) may name. */
const MANIFEST_MODEL_LIMIT = 10_000;
const RETRYABLE = new Set(["40P01", "40001"]);
/** Captured changes one drain step takes. */
const DRAIN_BATCH = 500;
/** Drain steps one `sequenceNow` run takes at most. */
const SEQUENCE_STEPS = 20;
/** How often the background loop of `start()` prunes (see `retention`). */
const PRUNE_INTERVAL = 3_600_000;
/** How often a process that doesn't drain tries to take over draining (the drainer stopped, or serves old rules). */
const LEASE_INTERVAL = 5_000;
/** The advisory lock drain steps hold for their transaction. */
/**
 * The queue is checked again this long after the last drain that took changes (each such drain re-arms the checks, so
 * under load they never fire). A write sends its notification only when it finds the queue empty, so one that inserted
 * while a drain ran and committed after the drain's last read is seen by these checks instead of the 250 ms poll.
 */
const FOLLOW_UP_MS = [3, 25];
/** Log entries one follow pass reads. */
const FOLLOW_BATCH = 1000;

/* ------------------------------------------------------------------------------------------------
 * Write transaction
 * ---------------------------------------------------------------------------------------------- */

/**
 * Applies a client transaction's operations through the rules. The capture triggers record every row it writes;
 * nothing here routes or logs.
 */
class TxWriter {
  /** `model:id` of rows this transaction wrote: the viewer knows they exist. */
  private readonly written = new Set<string>();
  /** Every row written, in order (what `beforeCommit` sees). */
  readonly writes: WriteRecord[] = [];
  private readonly interpreter: RuleInterpreter;
  private readonly viewer: { readonly id: string | null; readonly claims: SessionClaims };
  /** The operation being applied (what a rejection names). */
  at: { readonly model: string | null; readonly operation: Operation["type"] } | null = null;

  constructor(
    private readonly engine: SyncEngine,
    private readonly db: PgAccess,
    session: Session,
    private readonly system: boolean,
  ) {
    this.interpreter = new RuleInterpreter(engine.permissions, db);
    this.viewer = { id: session.viewer, claims: session.claims };
  }

  private get viewerId() {
    return this.viewer.id;
  }

  private get schema() {
    return this.engine.schema;
  }

  /**
   * The stored row an operation names, for update, archive, unarchive and delete. A row the viewer can't read is
   * refused exactly like a missing one, before any rule or field check could tell them apart. Rows this
   * transaction wrote count as readable: the viewer knows they exist.
   */
  private async existing(model: string, id: string): Promise<RowObject> {
    const row = await this.db.getForWrite(model, id, true);
    const readable = row && (this.system || this.written.has(`${model}:${id}`) || (await this.interpreter.canRead(model, row, this.viewer)));
    if (!readable) throw new Rejection("NotFound", `${model} ${id} not found`);
    return row;
  }

  /**
   * Every changed field must be in an update group whose `when` holds before and after the change (`updatedAt`
   * fields are in every group). A refusal names the fields, and the `$.anyOf` labels of the groups that failed.
   */
  private async allowUpdate(model: string, before: RowObject, after: RowObject, changed: readonly string[]) {
    if (this.system) return;
    const groups = this.engine.permissions.updateGroups(model);
    if (groups.length === 0) throw new Rejection("Forbidden", `update is not allowed on ${model}`);
    const stamped = this.schema.meta[model]!.updatedAtFields;
    const listed = (group: ModelUpdateGroup, field: string) => group.fields.includes(field) || stamped.includes(field);
    const unlisted = changed.filter((field) => !groups.some((group) => listed(group, field)));
    if (unlisted.length) throw new Rejection("Forbidden", `${model}.update ${unlisted.join(", ")} (not in any update group)`);
    const held = new Map<ModelUpdateGroup, boolean>();
    const holds = async (group: ModelUpdateGroup) => {
      let result = held.get(group);
      if (result === undefined) {
        result = (await this.interpreter.check(group.when, model, before, this.viewer)) && (await this.interpreter.check(group.when, model, after, this.viewer));
        held.set(group, result);
      }
      return result;
    };
    const refused: string[] = [];
    const failed = new Set<ModelUpdateGroup>();
    for (const field of changed) {
      const candidates = groups.filter((group) => listed(group, field));
      let allowed = false;
      for (const group of candidates) {
        if (await holds(group)) {
          allowed = true;
          break;
        }
      }
      if (allowed) continue;
      // An updatedAt field changed alongside refused fields says nothing new.
      if (!stamped.includes(field) || changed.every((other) => stamped.includes(other))) refused.push(field);
      for (const group of candidates) failed.add(group);
    }
    if (refused.length === 0) return;
    const labels = [...new Set([...failed].flatMap((group) => branchLabels(group.when)))];
    const reason = labels.length ? labels.map((label) => `${label}: no`).join(", ") : `no group allows ${refused.length === 1 ? "it" : "them"}`;
    throw new Rejection("Forbidden", `${model}.update ${refused.join(", ")} (${reason})`, labels);
  }

  /** A viewer who can't read a restricted field can't change it either. */
  private async allowRestricted(model: string, before: RowObject, changed: readonly string[]) {
    if (this.system) return;
    const unreadable: string[] = [];
    for (const field of this.schema.meta[model]!.restrictedFields) {
      if (changed.includes(field) && !(await this.interpreter.canReadField(model, field, before, this.viewer))) unreadable.push(field);
    }
    if (unreadable.length) throw new Rejection("Forbidden", `${model}.update ${unreadable.join(", ")} (the viewer can't read ${unreadable.length === 1 ? "it" : "them"})`);
  }

  private async allow(model: string, kind: "create" | "delete" | "archive", row: RowObject) {
    if (this.system) return;
    const rule = this.engine.permissions.rule(model, kind);
    if (!rule) throw new Rejection("Forbidden", `${kind} is not allowed on ${model}`);
    if (!(await this.interpreter.check(rule, model, row, this.viewer))) {
      const labels = branchLabels(rule);
      throw new Rejection("Forbidden", labels.length ? `${model}.${kind} (${labels.map((label) => `${label}: no`).join(", ")})` : `Not allowed to ${kind} ${model} ${row.id}`, labels);
    }
  }

  private async validate(model: string, type: "create" | "update" | "delete" | "archive" | "unarchive", before: RowObject | null, after: RowObject | null) {
    const validator = this.engine.permissions.validator(model);
    if (!validator || this.system) return;
    const error = await validator({ operation: type, before, after, viewer: this.viewerId, db: { find: (m, f, v) => this.db.find(m, f, v) } });
    if (error) throw new TransactionRejected("Validation", error);
  }

  /** `enforce` only checks: each listed field must already hold the enforced value. */
  private checkEnforced(model: string, row: RowObject, fields: Iterable<string>) {
    if (this.system) return;
    const enforced = this.engine.permissions.enforced(model);
    for (const field of fields) {
      const value = enforced[field];
      if (!value) continue;
      if (value.t === "claim") {
        const held = this.viewer.claims[value.name];
        if (typeof held !== "string" || row[field] == null || String(row[field]) !== held) {
          throw new Rejection("Forbidden", `${model}.${field} must equal the session's claim "${value.name}" (got ${JSON.stringify(row[field] ?? null)})`);
        }
        continue;
      }
      const expected = value.t === "viewerId" ? this.viewerId : value.v;
      if (!Object.is(row[field], expected)) {
        const described = value.t === "viewerId" ? "the viewer's id" : JSON.stringify(value.v);
        throw new Rejection("Forbidden", `${model}.${field} must equal ${described} (got ${JSON.stringify(row[field] ?? null)})`);
      }
    }
  }

  /** Clients write the models they receive; system writes (server jobs) may also write `serverOnly` ones. */
  private assertModel(model: string) {
    const meta = Object.hasOwn(this.schema.meta, model) ? this.schema.meta[model] : undefined;
    if (!meta || (meta.serverOnly && !this.system)) throw new Rejection("Validation", `Unknown model "${model}"`);
    return meta;
  }

  /**
   * Client values must fit their fields before any rule sees them: rules compare with `Object.is`, and Postgres
   * would coerce `"0"` to the `0` a rule refused.
   */
  private assertWritable(meta: ModelMeta, name: string, value: unknown) {
    if (this.system || isWritableValue(meta.fields[name]!, value)) return;
    const config = meta.fields[name]!;
    const expected = config.kind === "enum" ? `one of ${config.values!.map((option) => JSON.stringify(option)).join(", ")}` : `a ${config.kind}`;
    throw new Rejection("Validation", `${meta.name}.${name} must be ${expected}${config.nullable ? " or null" : ""} (got ${JSON.stringify(value) ?? String(value)})`);
  }

  async apply(op: Operation): Promise<void> {
    this.at = { model: operationModel(op), operation: op.type };
    switch (op.type) {
      case "create":
        return this.create(op.model, { ...op.data, id: op.id });
      case "restore":
        for (const row of op.rows) await this.create(row.model, row.data);
        return;
      case "update":
        return this.update(op.model, op.id, op.data, "update");
      case "archive":
      case "unarchive": {
        const meta = this.assertModel(op.model);
        if (!meta.archivable) throw new Rejection("Validation", `${op.model} is not archivable`);
        // Retention purges rows by `archivedAt`: a client-chosen time would turn archiving into deleting.
        const patch = op.type === "archive" ? (this.system ? { archivedAt: op.archivedAt, archivedBy: op.archivedBy } : { archivedAt: Date.now(), archivedBy: this.viewerId }) : { archivedAt: null, archivedBy: null };
        return this.update(op.model, op.id, patch, op.type);
      }
      case "delete":
        return this.delete(op.model, op.id);
    }
  }

  private async create(model: string, data: RowObject) {
    const meta = this.assertModel(model);
    const missing = this.db.tables.kind === "external" ? (storageOf(this.schema)?.models[model]?.requiredOmitted ?? []) : [];
    if (missing.length) {
      throw new Rejection(
        "Validation",
        `${model} rows can't be created through clientdb: ${missing.join(", ")} ${missing.length === 1 ? "is" : "are"} omitted from the schema but required without a database default`,
      );
    }
    const row: RowObject = {};
    for (const name of Object.keys(data)) if (!Object.hasOwn(meta.fields, name)) throw new Rejection("Validation", `Unknown field "${name}" on ${model}`);
    for (const name of meta.fieldNames) {
      const config = meta.fields[name]!;
      if (config.generated) {
        const given = data[name] !== undefined && data[name] !== null;
        if (given && !this.system) throw new Rejection("Validation", `"${name}" of ${model} is generated by the database; clients can't write it`);
        row[name] = given ? data[name] : null;
      } else if (data[name] !== undefined) row[name] = data[name];
      else if (config.hasDefault && name !== "id") row[name] = resolveDefault(config);
      else if (config.nullable) row[name] = null;
      else throw new Rejection("Validation", `Missing field "${name}" on ${model}`);
      if (!config.generated) this.assertWritable(meta, name, row[name]);
    }
    const archived = meta.archivable && !this.system && row.archivedAt !== null;
    if (meta.archivable && !this.system) {
      row.archivedAt = archived ? Date.now() : null;
      row.archivedBy = archived ? this.viewerId : null;
    }
    if (meta.idFrom) {
      const derived = meta.idFrom.map((f) => String(row[f])).join("|");
      if (data.id !== undefined && data.id !== derived) throw new Rejection("Validation", `${model} id must be ${meta.idFrom.join(" | ")}`);
      row.id = derived;
    }
    // Rules first: whether the id is taken is told only to a viewer allowed to create this row, and then the same
    // way whether or not they can read the row holding it.
    this.checkEnforced(model, row, Object.keys(this.engine.permissions.enforced(model)));
    await this.allow(model, "create", row);
    if (archived) await this.allow(model, "archive", row);
    await this.validate(model, "create", null, row);
    if (await this.db.getForWrite(model, row.id as string, false)) throw new Rejection("Conflict", `${model} ${row.id} already exists`);
    const stored = await this.db.insert(model, row);
    this.written.add(`${model}:${row.id}`);
    this.writes.push({ model, id: String(stored.id), operation: "create", before: null, after: stored });
  }

  private async update(model: string, id: string, data: RowObject, kind: "update" | "archive" | "unarchive") {
    const meta = this.assertModel(model);
    const before = await this.existing(model, id);
    const patch: RowObject = {};
    for (const [name, value] of Object.entries(data)) {
      if (!Object.hasOwn(meta.fields, name) || name === "id" || meta.idFrom?.includes(name)) throw new Rejection("Validation", `Cannot write field "${name}" on ${model}`);
      if (meta.fields[name]!.generated && !this.system) throw new Rejection("Validation", `"${name}" of ${model} is generated by the database; clients can't write it`);
      this.assertWritable(meta, name, value);
      if (!Object.is(before[name], value)) patch[name] = value;
    }
    // Before the no-op check: "unchanged" would confirm a guess of a value the viewer can't read.
    if (kind === "update") await this.allowRestricted(model, before, Object.keys(data));
    if (Object.keys(patch).length === 0) return;
    // Clients stamp `updatedAt` on their own updates; system writes get it here.
    const now = Date.now();
    if (kind === "update" && this.system) for (const field of meta.updatedAtFields) if (!(field in data)) patch[field] = now;
    const after = { ...before, ...patch };
    if (kind === "update") {
      this.checkEnforced(model, after, Object.keys(patch));
      await this.allowUpdate(model, before, after, Object.keys(patch));
    } else {
      await this.allow(model, "archive", before);
    }
    await this.validate(model, kind, before, after);
    const stored = await this.db.update(model, id, patch);
    this.written.add(`${model}:${id}`);
    this.writes.push({ model, id, operation: kind, before, after: stored });
  }

  private async delete(model: string, id: string) {
    this.assertModel(model);
    const row = await this.existing(model, id);
    await this.allow(model, "delete", row);
    await this.validate(model, "delete", row, null);
    const order: { model: string; id: string; row: RowObject }[] = [];
    const visited = new Set<string>();
    const visit = async (m: string, rowId: string, current: RowObject) => {
      visited.add(`${m}:${rowId}`);
      for (const childMeta of Object.values(this.schema.meta)) {
        for (const relation of Object.values(childMeta.forward)) {
          if (relation.target !== m) continue;
          for (const child of await this.db.find(childMeta.name, relation.fk, rowId)) {
            const childId = String(child.id);
            if (visited.has(`${childMeta.name}:${childId}`)) continue;
            if (relation.onDelete === "cascade") {
              const locked = await this.db.getForWrite(childMeta.name, childId, true);
              if (locked) await visit(childMeta.name, childId, locked);
            } else if (relation.onDelete === "setNull") {
              const locked = await this.db.getForWrite(childMeta.name, childId, true);
              if (!locked || locked[relation.fk] === null) continue;
              const stored = await this.db.update(childMeta.name, childId, { [relation.fk]: null });
              this.writes.push({ model: childMeta.name, id: childId, operation: "update", before: locked, after: stored });
            } else {
              throw new Rejection("Conflict", `Cannot delete ${m} ${rowId}: referenced by ${childMeta.name}.${relation.fk}`);
            }
          }
        }
      }
      order.push({ model: m, id: rowId, row: current });
    };
    await visit(model, id, row);
    for (const entry of order) {
      await this.db.delete(entry.model, entry.id);
      this.written.add(`${entry.model}:${entry.id}`);
      this.writes.push({ model: entry.model, id: entry.id, operation: "delete", before: entry.row, after: null });
    }
  }
}

/** A table name as the catalog has it: the last part of a qualified name, unquoted. */
function unquoted(table: string): string {
  const last = table.match(/("(?:[^"]|"")+"|[^."]+)$/)?.[1] ?? table;
  return last.startsWith('"') ? last.slice(1, -1).replaceAll('""', '"') : last;
}

/** Ends a transaction early with a result (a duplicate, a stale resend): thrown so the runner rolls back. */
class Finished {
  constructor(readonly result: { ok: true; duplicate?: boolean } | { ok: false; rejection: TransactionRejection }) {}
}

/** The model an operation writes (a restore's first row's). */
function operationModel(op: Operation): string | null {
  if (op.type === "restore") return op.rows[0]?.model ?? null;
  return op.model;
}

/* ------------------------------------------------------------------------------------------------
 * Connections
 * ---------------------------------------------------------------------------------------------- */

export interface ConnectOptions {
  readonly session: Session;
  readonly clientId: string;
  readonly send: (packet: SyncPacket) => void;
  /** Answers to `interest` replays. */
  readonly sendReplay?: (result: ReplayResult) => void;
  /** Resume from this sync id with these tokens (reconnect); omit to start at the head with no rows. */
  readonly since?: string | null;
  readonly knownTokens?: readonly string[];
  /** The access plan the client evaluates with. */
  readonly planHash?: string | null;
  /** The client's load mode (default `"schema"`), refused (`NotAllowedError`) beyond the session's `load`. */
  readonly load?: LoadMode;
  /** Further client ids whose transactions this connection relays (multi-tab leader). */
  readonly clientIds?: readonly string[];
  /** The addresses the client wants changes of (see `Hello.interest`); absent: every change it may read. */
  readonly interest?: readonly string[];
  /**
   * The manifest of the client's schema id (`ClientDB-Schema`, the `hello`'s `schema`): it receives rows only of models
   * whose hash it shares with the server, and its writes to others are refused (`SchemaOutdated`). Absent: every model
   * (in-process clients built on the server's schema).
   */
  readonly manifest?: SchemaManifest;
  /** In-process clients (`connectClient`): resolves once what the client started on received packets (loads, revalidations) is applied; `idle()` waits for it. */
  readonly applied?: () => Promise<void>;
  /**
   * The engine dropped the connection: a delivery or a write failed on a database error, so what it should have
   * sent is lost. Close the transport; the client reconnects, resumes from the last sync id it received and resends
   * its unconfirmed transactions.
   */
  readonly abort?: (error: unknown) => void;
}

export class Connection {
  readonly clientIds: Set<string>;
  /** What the stream reached: tokens as of `cursor`, interest, plan. */
  readonly stream: StreamState;
  /** The last log position delivered (or skipped as irrelevant) to the connection. */
  cursor = 0;
  position = "0";
  private queue: Promise<void> = Promise.resolve();
  /** Deliveries queued and not finished. */
  private pending = 0;
  /** Tokens published tokens actions give the connection, by how many of them are not delivered yet. */
  private readonly expected = new Map<string, number>();
  /** The tokens the fanout index lists the connection under (see `FanoutIndex`). */
  readonly indexed = new Set<string>();
  closed = false;
  /** The verified session; its claims and read-only flag change through `engine.updateSession`. */
  session: Session;
  readonly load: LoadMode;

  /** What the connection needs once connected (not the hello's token and interest lists). */
  readonly options: Pick<ConnectOptions, "session" | "clientId" | "send" | "sendReplay" | "applied" | "abort" | "manifest">;

  constructor(
    private readonly engine: SyncEngine,
    options: ConnectOptions,
  ) {
    const { session, clientId, send, sendReplay, applied, abort, manifest } = options;
    this.options = { session, clientId, send, sendReplay, applied, abort, manifest };
    this.clientIds = new Set([options.clientId, ...(options.clientIds ?? [])]);
    this.session = options.session;
    this.load = options.load ?? "schema";
    this.stream = {
      tenantId: options.session.tenant,
      viewerId: options.session.viewer,
      clientIds: this.clientIds,
      walk: new Set(),
      interest: options.interest ? new Set(options.interest) : null,
      planHash: options.planHash ?? null,
      models: engine.sharedModels(options.manifest),
    };
  }

  get tenantId() {
    return this.session.tenant;
  }
  get viewerId() {
    return this.session.viewer;
  }

  /**
   * Runs a delivery after the earlier ones, at once when none is pending. One that fails drops the connection: its
   * cursor can't move past the loss.
   */
  enqueue(task: () => Promise<void>) {
    const run = async () => {
      try {
        if (!this.closed) await task();
      } finally {
        this.pending--;
      }
    };
    this.queue = (this.pending++ === 0 ? run() : this.queue.then(run)).catch((error) => this.drop(error));
    return this.queue;
  }

  /** `enqueue` for a task that is usually synchronous: run in place when nothing is pending (most deliveries). */
  enqueueNow(task: () => void | Promise<void>) {
    if (this.pending !== 0) {
      void this.enqueue(async () => task());
      return;
    }
    if (this.closed) return;
    let result: void | Promise<void>;
    try {
      result = task();
    } catch (error) {
      this.drop(error);
      return;
    }
    // A task that turned out asynchronous holds later deliveries until it settles.
    if (result instanceof Promise) void this.enqueue(() => result);
  }

  /** A published tokens action will give the connection these tokens: entries after it must reach the connection. */
  expectTokens(add: readonly string[]) {
    for (const stored of add) {
      const token = heldToken(stored);
      this.expected.set(token, (this.expected.get(token) ?? 0) + 1);
      this.engine.fanout.route(this, token);
    }
  }

  /** Forgets announced tokens whose action was delivered (or skipped). */
  unexpect(add: readonly string[]) {
    for (const stored of add) {
      const token = heldToken(stored);
      const count = (this.expected.get(token) ?? 1) - 1;
      if (count > 0) this.expected.set(token, count);
      else this.expected.delete(token);
    }
  }

  /** Indexes the connection under exactly its tokens and the expected ones. */
  reindex() {
    for (const token of this.stream.walk) this.engine.fanout.route(this, token);
    for (const token of [...this.indexed]) if (!this.stream.walk.has(token) && !this.expected.has(token)) this.engine.fanout.unroute(this, token);
  }

  addClientId(clientId: string) {
    if (this.clientIds.has(clientId)) return;
    this.clientIds.add(clientId);
    this.engine.fanout.addClientId(this, clientId);
  }

  /** Drops the connection: it can't continue from its cursor (see `ConnectOptions.abort`). */
  drop(error: unknown) {
    if (this.closed) return;
    console.error("clientdb: dropping a connection; its client resumes from its last sync id", error);
    this.close();
    this.options.abort?.(error);
  }

  settled() {
    return Promise.all([this.queue, this.mutations, this.options.applied?.()]).then(() => {});
  }

  send(packet: SyncPacket) {
    if (this.closed) return;
    this.engine.options.onDeliver?.(this, packet);
    this.options.send(packet);
  }

  /** Sends transactions from this client; rejections are answered directly, confirmations arrive via the log. */
  private mutations: Promise<void> = Promise.resolve();
  mutate(transactions: readonly WireTransaction[]): Promise<void> {
    this.mutations = this.mutations.then(async () => {
      if (this.closed) return;
      for (const tx of transactions) {
        // Confirmations are routed by the transaction's own client id (a multi-tab leader relays others').
        const clientId = tx.clientId || this.options.clientId;
        this.addClientId(clientId);
        const result = await this.engine.mutate({ session: this.session, clientId, manifest: this.options.manifest }, tx);
        if (!result.ok) this.send({ syncId: null, actions: [], rejected: [result.rejection] });
        // Already applied earlier (resend after reconnect): its confirmation may have been missed.
        else if (result.duplicate) this.send({ syncId: null, actions: [], confirmed: [tx.clientTransactionId] });
      }
    }).catch((error) => this.drop(error));
    return this.mutations;
  }

  /**
   * A barrier (the socket's `sync`): resolves, with the stream's position, once the transactions this connection
   * received so far are applied and everything committed before the call is delivered to it.
   */
  async barrier(): Promise<string> {
    await this.mutations;
    await this.engine.sequenceNow();
    const published = this.engine.publishedThrough();
    // Entries published so far are queued to their recipients ahead of this step: the ones this connection wasn't
    // sent aren't for it, and it is past them too.
    await this.enqueue(async () => {
      if (published && published.position > this.cursor) {
        this.cursor = published.position;
        this.position = formatPosition(published.position, published.nonce);
      }
    });
    return this.position;
  }

  /** More addresses the client wants (`interest`), with the replay of what they received behind the stream. */
  addInterest(add: readonly string[], replay: Replay | undefined): Promise<void> {
    return this.enqueue(async () => {
      if (this.stream.interest) for (const address of add) this.stream.interest.add(address);
      if (!replay) return;
      const result = await this.engine.replay(this.session, this.clientIds, replay, this.cursor);
      if (!this.closed) this.options.sendReplay?.(result);
    });
  }

  close() {
    this.closed = true;
    this.engine.disconnect(this);
  }
}

/* ------------------------------------------------------------------------------------------------
 * Engine
 * ---------------------------------------------------------------------------------------------- */

/** Models reachable from each model through foreign keys (children, grandchildren; itself when it refers to itself). */
function descendantModels(schema: AnySchema): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const model of Object.keys(schema.meta)) {
    const found: string[] = [];
    const pending = [model];
    while (pending.length) {
      const current = pending.shift()!;
      for (const child of Object.values(schema.meta)) {
        if (found.includes(child.name)) continue;
        if (Object.values(child.forward).some((relation) => relation.target === current)) {
          found.push(child.name);
          pending.push(child.name);
        }
      }
    }
    out.set(model, found);
  }
  return out;
}

export class SyncEngine<S extends AnySchema = AnySchema> {
  readonly plan: AccessPlan;
  readonly compiled: CompiledAccess;
  readonly schema: S;
  readonly permissions: Permissions<S>;
  readonly tables: Tables;
  readonly predicates: PredicateCompiler;
  readonly specs: ReadonlyMap<string, CaptureSpec>;
  private readonly drainContext: DrainContext;
  private readonly connections = new Set<Connection>();
  readonly fanout = new FanoutIndex();
  private readonly recentLog: RecentLog;
  private sequencing: Promise<void> | null = null;
  private sequencingNext: Promise<void> | null = null;
  private leaseClient: PoolClient | null = null;
  private leader = false;
  private lastLeaseAttempt = 0;
  private running = false;
  private passRunning: Promise<unknown> | null = null;
  private wakeRequested = false;
  private timer: ReturnType<typeof setInterval> | null = null;
  private followUps: ReturnType<typeof setTimeout>[] = [];
  /** Drain steps that took changes, so far. */
  private drainedSteps = 0;
  private lastPublished = 0;
  /** The nonce of the entry at `lastPublished` (null: not known), to notice a log restored from a backup. */
  private lastPublishedNonce: string | null = null;
  /** `eager: true` relations by parent model. */
  private readonly eagerChildren = new Map<string, EagerChild[]>();
  /** Viewers (`tenant\0viewer`) already warned about a large bootstrap. */
  private readonly warnedBootstraps = new Set<string>();
  /** Viewers (`tenant\0viewer`) whose stored tokens exist. */
  private readonly storedViewers = new Set<string>();
  /** Bootstrap chunks served from `snapshotStore` and read again. */
  readonly stats = { snapshotHits: 0, snapshotMisses: 0 };
  /** Per model: what its chunks are keyed by (`snapshotStore`), or null when it isn't cached. */
  private readonly chunkKinds = new Map<string, { readonly kinds: ReadonlySet<string>; readonly exact: ReadonlySet<string> } | null>();
  /** `options.retention` in milliseconds. */
  readonly retention: Retention;
  private lastPrune = 0;
  private pruning: Promise<unknown> | null = null;

  constructor(readonly options: EngineOptions<S, any>) {
    this.schema = engineSchema(options);
    this.retention = parseRetention(options.retention);
    this.permissions = options.permissions;
    this.compiled = compilePlan(this.schema, options.permissions);
    this.plan = this.compiled.plan;
    warnUnprovenRelations(this.schema, this.compiled);
    const storage = storageOf(this.schema);
    this.tables = options.tables ?? (storage ? new ExternalTables(this.schema, storage) : new NativeTables(this.schema));
    this.predicates = new PredicateCompiler(this.plan, this.tables);
    this.specs = captureSpecs(this.schema, this.compiled, options.permissions);
    const viewerModels = new Set<string>([options.permissions.viewerModel, ...this.compiled.membershipSources.map((source) => source.model)]);
    for (const kind of this.compiled.kinds.values()) if (kind.anchor.t === "composed") viewerModels.add(kind.anchor.source);
    for (const group of Object.values(options.permissions.groups)) for (const model of Object.keys(group.affects ?? {})) viewerModels.add(model);
    this.drainContext = {
      schema: this.schema,
      tables: this.tables,
      compiled: this.compiled,
      permissions: options.permissions,
      specs: this.specs,
      descendants: descendantModels(this.schema),
      viewerModels,
    };
    this.recentLog = new RecentLog(options.recentLogActions ?? 50_000);
    for (const meta of Object.values(this.schema.meta)) {
      if (!this.syncs(meta.name)) continue;
      for (const relation of Object.values(meta.forward)) {
        if (!relation.eager) continue;
        let children = this.eagerChildren.get(relation.target);
        if (!children) this.eagerChildren.set(relation.target, (children = []));
        children.push({ model: meta.name, relation });
      }
    }
    const dispose = (Symbol as { asyncDispose?: symbol }).asyncDispose;
    if (dispose) Object.defineProperty(this, dispose, { value: () => this.close() });
  }

  /** Whether clients receive `model`: it has a read rule (`serverOnly` models never do). */
  syncs(model: string): boolean {
    return Object.hasOwn(this.plan.models, model);
  }

  private opened: { pool: Pool; owned: boolean; url: string | null } | null = null;
  private directPool: Pool | null = null;

  /** Opened on first use, so creating the engine at module scope (e.g. during `next build`) needs no database. */
  private get database() {
    if (!this.opened) {
      this.opened = openDatabase(this.options.database);
      // The server can terminate connections (failover, restarts). node-postgres reports it on the pool for idle
      // ones and on the client for checked-out ones (after failing its query); without listeners it crashes the process.
      this.opened.pool.on("error", (error) => console.warn("clientdb: idle Postgres connection error", error.message));
      this.opened.pool.on("connect", (client) => client.on("error", (error) => console.warn("clientdb: Postgres connection lost", error.message)));
    }
    return this.opened;
  }

  get pool(): Pool {
    return this.directPool ?? this.database.pool;
  }

  /**
   * Runs `fn` with the engine on a direct connection (`directUrl`, `DIRECT_URL`, or the database URL when it
   * isn't a pooler): `migrate()` holds a session-level advisory lock, which a transaction pooler can't keep.
   */
  async withDirectConnection<T>(fn: () => Promise<T>): Promise<T> {
    const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env ?? {};
    const direct = this.options.directUrl ?? env.DIRECT_URL;
    if (!direct) {
      const url = this.database.url;
      if (url && looksPooled(url)) {
        throw new Error("engine.migrate() needs a direct database connection, but the database URL goes through a transaction pooler. Set DIRECT_URL (or the directUrl option) to the non-pooled URL.");
      }
      return fn();
    }
    if (looksPooled(direct)) throw new Error("engine.migrate(): DIRECT_URL looks like a pooled connection (pooler host or port); use the direct one");
    const pool = new pg.Pool({ connectionString: direct, max: 4 });
    pool.on("error", () => {});
    pool.on("connect", (client) => client.on("error", () => {}));
    this.directPool = pool;
    try {
      return await fn();
    } finally {
      this.directPool = null;
      await pool.end();
    }
  }

  /** Stops the sequencer and closes the pool the engine opened (a pool passed in stays open). */
  async close(): Promise<void> {
    await this.stop();
    if (this.opened?.owned) await this.opened.pool.end();
    this.opened = null;
  }

  /* ----------------------------------------------------------------------------------------------
   * Setup
   * -------------------------------------------------------------------------------------------- */

  /** What setup installs: storage, model tables, capture triggers. */
  setupInput(): SetupInput {
    return { schema: this.schema, tables: this.tables, compiled: this.compiled, permissions: this.permissions, bulkRows: this.options.bulkRows ?? 1000, rowLevelSecurity: this.options.rowLevelSecurity };
  }

  /**
   * Brings the database to this engine (schema `clientdb`, model tables, capture triggers, the served plan) and
   * returns the statements it ran; with `printSql`, returns them without running anything (`clientdb setup --print-sql`).
   */
  async setup(options: { printSql?: boolean } = {}): Promise<string[]> {
    const { setupDatabase } = await import("./migrations");
    const { statements } = await setupDatabase(this as unknown as SyncEngine, options);
    if (!options.printSql) this.markSetUp();
    return statements;
  }

  private servingCheck: Promise<string | null> | null = null;
  /** The database served this engine once: a later difference means another release ran setup since. */
  private served = false;
  private readonly reportedProblems = new Set<string>();

  /** Called by `setup()` and `migrate()`: the database now serves this engine. */
  markSetUp() {
    this.servingCheck = Promise.resolve(null);
    this.served = true;
    this.storedViewers.clear();
  }

  /**
   * Null when this engine may serve clients; otherwise why not. With `setup: "auto"` the first check runs setup;
   * once the database served this engine, it never runs setup again (a process of the previous release must not
   * bring its rules back during a rolling deploy). A passing check is cached; a failing one is re-checked on the next
   * call, so a setup run by another process takes effect without a restart.
   */
  async servingProblem(): Promise<string | null> {
    this.servingCheck ??= (async () => {
      const { migrationProblem, setupDatabase } = await import("./migrations");
      const problem = await migrationProblem(this as unknown as SyncEngine);
      if (problem === null) {
        await this.recordOwnSchema();
        this.served = true;
        return null;
      }
      if (this.options.setup === "verify" || this.served) return problem;
      await setupDatabase(this as unknown as SyncEngine);
      this.served = true;
      return null;
    })();
    const check = this.servingCheck;
    const problem = await check.catch((error: Error) => `cannot set up the database: ${error.message}`);
    if (problem === null) return null;
    if (this.servingCheck === check) this.servingCheck = null;
    const message = `clientdb: refusing to serve clients: ${problem}. Run \`npx clientdb setup <module>\` (or \`await engine.setup()\`) and retry.`;
    if (!this.reportedProblems.has(message)) {
      this.reportedProblems.add(message);
      console.error(message);
    }
    return message;
  }

  private async ready(): Promise<void> {
    const problem = await this.servingProblem();
    if (problem) throw new Unavailable(problem);
  }

  private servedVersion: string | null = null;

  /**
   * Refuses to go on when another process switched the database to other permission rules or another schema:
   * deciding with this process's own would send the wrong rows.
   */
  async assertServingPlan(client: Queryable): Promise<void> {
    await this.loadServedVersion();
    this.assertServedVersion((await client.query(`SELECT version FROM clientdb.plan WHERE id = 1`)).rows[0]?.version ?? null);
  }

  private async loadServedVersion() {
    this.servedVersion ??= (await import("./migrations")).servingVersion(this as unknown as SyncEngine);
  }

  /** Throws `Unavailable` unless the database serves this process's rules and schema (`served`: the stored version). */
  private assertServedVersion(served: string | null) {
    if (served === this.servedVersion) return;
    this.servingCheck = null;
    throw new Unavailable(
      served === null
        ? "setup has never run on this database"
        : "the database serves other permission rules or another schema than this process was built with; replace it with the new release",
    );
  }

  /**
   * The tenant a transaction is scoped to, checked: external tables map models onto the app's own tables, which
   * hold one set of rows, so they serve the default tenant only.
   */
  tenantScope(tenantId: string): string {
    if (this.tables.kind === "external" && tenantId !== DEFAULT_TENANT && tenantId !== "*") {
      throw new Error(
        `clientdb: refusing tenant "${tenantId}": external tables hold the rows of the default tenant only. Serve tenants with engine-owned tables, or keep \`tenant\` out of sessions.`,
      );
    }
    return tenantId;
  }

  /** Runs `fn` in a transaction scoped to `tenantId` (`"*"` for system jobs across tenants). */
  async withTenant<T>(tenantId: string, fn: (client: PoolClient) => Promise<T>, begin = "BEGIN"): Promise<T> {
    this.tenantScope(tenantId);
    const client = await this.pool.connect();
    try {
      await client.query(begin);
      await client.query(`SELECT set_config('clientdb.tenant', $1, true)`, [tenantId]);
      const result = await fn(client);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }

  /* ----------------------------------------------------------------------------------------------
   * Sequencing: drain and publish
   * -------------------------------------------------------------------------------------------- */

  /** Starts draining (if this instance wins the lease) and follows the log to its connections. */
  async start() {
    if (this.running) return;
    this.running = true;
    await this.servingProblem();
    this.leaseClient = await this.pool.connect();
    const lease = await this.leaseClient.query(`SELECT pg_try_advisory_lock(hashtext('clientdb_sequencer')) AS ok`);
    this.leader = lease.rows[0].ok === true;
    // The capture trigger notifies when the queue was empty and drains notify the followers; the timer stays as the
    // fallback for notifications lost with a dropped connection, and for a queue that filled while a drain ran.
    this.leaseClient.on("notification", this.notified);
    await this.leaseClient.query(this.leader ? "LISTEN clientdb_changes; LISTEN clientdb_log" : "LISTEN clientdb_log");
    const head = await this.pool.query(`SELECT head, (SELECT nonce FROM clientdb.log WHERE position = head) AS nonce FROM clientdb.head WHERE id = 1`);
    this.lastPublished = Number(head.rows[0]?.head ?? 0);
    this.lastPublishedNonce = head.rows[0]?.nonce ?? null;
    this.timer = setInterval(() => this.wake(), 250);
  }

  private readonly notified = () => this.wake();

  private async takeLease() {
    if (!this.leaseClient || Date.now() - this.lastLeaseAttempt < LEASE_INTERVAL) return;
    this.lastLeaseAttempt = Date.now();
    if (await this.servingProblem()) return;
    const lease = await this.leaseClient.query(`SELECT pg_try_advisory_lock(hashtext('clientdb_sequencer')) AS ok`);
    if (lease.rows[0].ok !== true) return;
    this.leader = true;
    await this.leaseClient.query("LISTEN clientdb_changes");
  }

  private async releaseLease() {
    if (!this.leaseClient) return;
    this.leader = false;
    this.lastLeaseAttempt = Date.now();
    await this.leaseClient.query("UNLISTEN clientdb_changes");
    await this.leaseClient.query(`SELECT pg_advisory_unlock(hashtext('clientdb_sequencer'))`);
  }

  async stop() {
    this.running = false;
    if (this.timer) clearInterval(this.timer);
    for (const timer of this.followUps.splice(0)) clearTimeout(timer);
    await this.passRunning;
    await this.pruning;
    if (this.leaseClient) {
      this.leaseClient.off("notification", this.notified);
      await this.leaseClient.query("UNLISTEN *");
      if (this.leader) await this.leaseClient.query(`SELECT pg_advisory_unlock(hashtext('clientdb_sequencer'))`);
      this.leaseClient.release();
    }
    this.leaseClient = null;
  }

  /** Wakeup hint (out-of-band; a lost hint only adds poll latency). */
  wake() {
    if (!this.running) return;
    if (this.leader && !this.pruning && Date.now() - this.lastPrune >= PRUNE_INTERVAL) {
      this.pruning = this.prune()
        .catch((error: Error) => console.warn("clientdb: pruning failed", error.message))
        .finally(() => {
          this.pruning = null;
        });
    }
    if (this.passRunning) {
      this.wakeRequested = true;
      return;
    }
    // Publishing always tails the log, so entries drained by other processes (inline/serverless) reach this
    // process's WebSocket connections too.
    const drained = this.drainedSteps;
    this.passRunning = (this.leader ? this.sequenceNow() : this.takeLease().then(() => (this.leader ? this.sequenceNow() : this.followAll())))
      .then(() => {
        if (this.leader && this.drainedSteps !== drained) this.scheduleFollowUps();
      })
      // The timer wakes it again: a failed pass (a deadlock, a dropped connection) is retried, not fatal.
      .catch(async (error: Error) => {
        // Another release ran setup: its processes drain with the rules the database serves.
        if (error instanceof Unavailable && this.leader) await this.releaseLease();
        console.warn("clientdb: background pass failed", error.message);
      })
      .finally(() => {
        this.passRunning = null;
        if (this.wakeRequested) {
          this.wakeRequested = false;
          this.wake();
        }
      });
  }

  private scheduleFollowUps() {
    for (const timer of this.followUps) clearTimeout(timer);
    this.followUps = FOLLOW_UP_MS.map((ms) => setTimeout(() => this.checkQueue(), ms));
  }

  private checkQueue() {
    if (!this.running || !this.leader || this.passRunning) return;
    this.pool
      .query(`SELECT EXISTS (SELECT 1 FROM clientdb.changes) AS queued`)
      .then((result) => {
        if (result.rows[0]?.queued) this.wake();
      })
      .catch(() => {});
  }

  /**
   * Drains what was committed before the call (inline mode: after a push, before a read), up to `SEQUENCE_STEPS`
   * batches; a longer backlog continues in the background loop. Calls while a run is in progress share the one run
   * that starts after it.
   */
  sequenceNow(): Promise<void> {
    if (!this.sequencing) {
      this.sequencing = this.sequenceAll().finally(() => {
        this.sequencing = null;
      });
      return this.sequencing;
    }
    this.sequencingNext ??= this.sequencing
      .catch(() => {})
      .then(() => {
        this.sequencingNext = null;
        return this.sequenceNow();
      });
    return this.sequencingNext;
  }

  private async sequenceAll() {
    const batch = this.options.batchSize ?? DRAIN_BATCH;
    for (let step = 0; step < SEQUENCE_STEPS; step++) {
      const taken = await this.drainStep(batch);
      if (taken) this.drainedSteps++;
      if (this.connections.size) await this.followAll();
      if (taken < batch) return;
    }
    // A backlog: the background loop continues with it, and callers aren't held up for longer.
    this.wake();
  }

  /**
   * One drain step (`drain`): a batch of captured changes turned into log entries in one REPEATABLE READ transaction.
   * Safe from any number of processes: a step runs under a transaction-scoped advisory lock (it works through
   * transaction poolers); one that finds it taken waits for the holder in a transaction of its own and returns if the
   * holder left nothing queued, else starts again with a snapshot that includes the holder's commit. The head row lock
   * stays the guarantee; a step that still lost the race retries.
   */
  private async drainStep(batchSize: number): Promise<number> {
    for (let attempt = 0; ; attempt++) {
      const client = await this.pool.connect();
      let result: { taken: number; entries: LogEntry[] } | null = null;
      try {
        await this.loadServedVersion();
        // One round trip: the transaction, the lock, the tenant scope and the plan the database serves.
        const started = (await client.query(
          `BEGIN ISOLATION LEVEL REPEATABLE READ; SELECT pg_try_advisory_xact_lock(${DRAIN_LOCK}) AS ok, set_config('clientdb.tenant', '*', true), (SELECT version FROM clientdb.plan WHERE id = 1) AS version`,
        )) as unknown as { rows: { ok: boolean; version: string | null }[] }[];
        const { ok: locked, version } = started[1]!.rows[0]!;
        if (locked) {
          this.assertServedVersion(version);
          result = await drain(this.drainContext, client, batchSize);
          await client.query("COMMIT");
          if (result.entries.length) await notifyFollowers(client).catch(() => {});
        } else {
          await client.query("ROLLBACK");
          // Waits for the holder, then sees whether anything is still queued: the holder drained what was committed
          // before its snapshot, usually this caller's changes too, and with nothing queued there is nothing left to wait
          // for (every waiter would otherwise race for the lock again). Any change row counts, not only ids past
          // `drained`: ids are drawn at insert, so a change committed after the holder's snapshot can have a lower id
          // than one the holder took.
          const waited = (await client.query(
            `BEGIN; SELECT pg_advisory_xact_lock(${DRAIN_LOCK}); COMMIT; SELECT EXISTS (SELECT 1 FROM clientdb.changes) AS queued`,
          )) as unknown as { rows: { queued?: boolean }[] }[];
          if (!waited[3]!.rows[0]?.queued) return 0;
        }
      } catch (error) {
        await client.query("ROLLBACK").catch(() => {});
        const code = (error as { code?: string }).code;
        if (code && RETRYABLE.has(code) && attempt < 50) {
          await new Promise((resolve) => setTimeout(resolve, Math.random() * Math.min(50, 2 ** attempt)));
          continue;
        }
        throw error;
      } finally {
        client.release();
      }
      if (!result) continue;
      // Entries drained by other processes come between: those follow the log in order.
      if (result.entries.length && result.entries[0]!.position <= this.lastPublished) this.rewind(result.entries[0]!.position - 1);
      if (result.entries.length && result.entries[0]!.position === this.lastPublished + 1) this.publish(result.entries);
      return result.taken;
    }
  }

  /** Publishes every log entry after the last published one to this process's connections. */
  private async followAll() {
    while ((await this.followPass()) === FOLLOW_BATCH);
  }

  private async followPass(): Promise<number> {
    if (this.lastPublishedNonce !== null) {
      const published = await this.pool.query(`SELECT head, (SELECT nonce FROM clientdb.log WHERE position = $1) AS nonce FROM clientdb.head WHERE id = 1`, [this.lastPublished]);
      const row = published.rows[0];
      if (row && row.nonce !== this.lastPublishedNonce) this.rewind(Math.min(Number(row.head), this.lastPublished - 1));
    }
    const result = await this.pool.query(
      `SELECT position, nonce, tenant_id, action, (SELECT nonce FROM clientdb.log WHERE position = $1) AS published_nonce FROM clientdb.log WHERE position > $1 ORDER BY position LIMIT ${FOLLOW_BATCH}`,
      [this.lastPublished],
    );
    // The last entry this process published isn't in the log any more (restored from a backup, or pruned): the
    // entries kept in memory may not be the log's.
    const kept = this.recentLog.last;
    if (kept && result.rows.length && result.rows[0].published_nonce !== kept.nonce) this.recentLog.clear();
    // Positions have no gaps: missing ones were pruned (by another process) before this one published them, and
    // connections that still need them can't continue.
    let expected = this.lastPublished + 1;
    for (const row of result.rows) {
      const position = Number(row.position);
      if (position > expected) {
        const missing = `log entries ${expected}–${position - 1} were pruned before this process delivered them`;
        for (const connection of this.connections) if (connection.cursor < position - 1) connection.drop(new Error(missing));
      }
      expected = position + 1;
    }
    this.publish(result.rows.map((row) => ({ position: Number(row.position), nonce: row.nonce, tenantId: row.tenant_id, action: row.action })));
    return result.rows.length;
  }

  /**
   * The log holds other entries than this process published at or below `lastPublished`: the database was restored
   * from a backup. Connections past `position` are past the backup and start over when they reconnect.
   */
  private rewind(position: number) {
    this.recentLog.clear();
    this.tokenCache.clear();
    for (const connection of this.connections) if (connection.cursor > position) connection.drop(new Error("the server log was restored from a backup past this connection's position"));
    this.lastPublished = position;
    this.lastPublishedNonce = null;
  }

  /** The last log entry published to this process's connections (null: not known since a restore). */
  publishedThrough(): { position: number; nonce: string } | null {
    return this.lastPublishedNonce === null ? null : { position: this.lastPublished, nonce: this.lastPublishedNonce };
  }

  private publish(entries: readonly LogEntry[]) {
    const fresh = entries.filter((entry) => entry.position > this.lastPublished);
    if (!fresh.length) return;
    // The head went back: the database was restored from a backup, and the entries kept in memory are gone.
    if (fresh[0]!.position <= (this.recentLog.last?.position ?? 0)) this.recentLog.clear();
    // Each connection gets only the entries the index routes to it (a superset; delivery decides), in order.
    const byConnection = new Map<Connection, LogEntry[]>();
    const recipients = new Set<Connection>();
    for (const entry of fresh) {
      this.lastPublished = entry.position;
      this.lastPublishedNonce = entry.nonce;
      this.recentLog.append(entry);
      if (entry.action.kind === "tokens") {
        this.tokensChangedAt.set(`${entry.tenantId}\u0000${entry.action.viewer}`, entry.position);
        for (const connection of this.fanout.viewerConnections(entry.tenantId, entry.action.viewer)) connection.expectTokens(entry.action.add);
      }
      if (entry.action.kind === "plan") this.allTokensChangedAt = entry.position;
      recipients.clear();
      this.fanout.recipients(entry, recipients);
      for (const connection of recipients) {
        const entries = byConnection.get(connection);
        if (entries) entries.push(entry);
        else byConnection.set(connection, [entry]);
      }
    }
    this.packets.clear();
    for (const [connection, entries] of byConnection) connection.enqueueNow(() => this.deliverTo(connection, entries));
  }

  /**
   * Packets of the latest publish by content: recipients that get the same actions at the same position share one
   * packet (and so its serialization and encoded frame).
   */
  private readonly packets = new Map<string, SyncPacket>();
  /** Viewers' tokens as read at a position (see `sessionTokens`), and where tokens actions last changed them. */
  private readonly tokenCache = new Map<string, { readonly tokens: string[]; readonly qualified: readonly string[]; readonly at: number }>();
  private readonly tokensChangedAt = new Map<string, number>();
  private allTokensChangedAt = 0;
  private readonly positions = new WeakMap<LogEntry, string>();

  /** An entry's position as a sync id, formatted once for all its recipients. */
  private positionOf(entry: LogEntry): string {
    let position = this.positions.get(entry);
    if (position === undefined) this.positions.set(entry, (position = formatPosition(entry.position, entry.nonce)));
    return position;
  }
  private readonly actionIds = new WeakMap<object, number>();
  private nextActionId = 0;

  private sharedPacket(syncId: string, out: Delivered, plan: AccessPlan | null): SyncPacket {
    let key = `${syncId}\u0000${plan ? "p" : ""}\u0000${out.confirmed.join(",")}\u0000`;
    for (const action of out.actions) {
      let id = this.actionIds.get(action);
      if (id === undefined) this.actionIds.set(action, (id = this.nextActionId++));
      key += `${id},`;
    }
    let packet = this.packets.get(key);
    if (!packet) this.packets.set(key, (packet = { syncId, actions: out.actions, confirmed: out.confirmed, ...(plan ? { plan } : {}) }));
    return packet;
  }

  private deliverTo(connection: Connection, entries: readonly LogEntry[]) {
    for (const entry of entries) {
      const action = entry.action;
      if (action.kind === "tokens" && action.viewer === connection.viewerId && entry.tenantId === connection.tenantId) connection.unexpect(action.add);
    }
    const pending = entries[0]!.position > connection.cursor ? entries : entries.filter((entry) => entry.position > connection.cursor);
    if (!pending.length) {
      connection.reindex();
      return;
    }
    const tokensMove = pending.some((entry) => entry.action.kind === "tokens" && entry.action.viewer === connection.viewerId);
    const before = tokensMove ? new Set(connection.stream.walk) : null;
    const out: Delivered = { actions: [], confirmed: [] };
    deliver(this.schema, this.plan, pending, connection.stream, out);
    const last = pending[pending.length - 1]!;
    connection.cursor = last.position;
    connection.position = this.positionOf(last);
    if (before) {
      connection.reindex();
      const removed = [...before].filter((token) => !connection.stream.walk.has(token));
      if (removed.length) this.accessRemoved(connection.session, removed, "rules");
    }
    if (out.actions.length || out.confirmed.length) {
      const plan = out.actions.some((action) => action.type === "plan" && action.hash === this.plan.hash) ? this.plan : null;
      connection.send(this.sharedPacket(connection.position, out, plan));
    }
  }

  /**
   * Applies a live connection's re-checked session (same viewer and tenant): its claims and read-only flag. Lost or
   * gained claims send a tokens delta (the client drops rows it could read only through them, or loads what the new
   * ones grant). Resolves once the delta was sent.
   */
  updateSession(connection: Connection, session: Session): Promise<void> {
    if (session.viewer !== connection.viewerId || session.tenant !== connection.tenantId) throw new Error("updateSession: a connection's viewer and tenant never change");
    assertLoadAllowed(session, connection.load);
    const after = claimTokens(session.claims);
    const expected = [...after, ...(connection.stream.qualified?.keys() ?? [])];
    connection.expectTokens(expected);
    return connection.enqueue(async () => {
      const before = claimTokens(connection.session.claims);
      connection.session = session;
      connection.unexpect(expected);
      const { add, remove } = applyClaims(connection.stream, before, after);
      connection.reindex();
      if (!add.length && !remove.length) return;
      if (remove.length) this.accessRemoved(session, remove, "claim");
      // At the connection's position: answers read before it are stale (an unpositioned change would make every answer stale until the stream moves).
      connection.send({ syncId: connection.position, actions: [{ type: "tokens", add, remove }] });
    });
  }

  /** Calls a hook without letting it break sync: errors (and rejected promises) are logged. */
  private callHook<E>(name: keyof EngineHooks, hook: ((event: E) => void | Promise<void>) | undefined, event: E) {
    if (!hook) return;
    const failed = (error: unknown) => console.error(`clientdb: hooks.${name} threw`, error);
    try {
      void Promise.resolve(hook(event)).catch(failed);
    } catch (error) {
      failed(error);
    }
  }

  private accessRemoved(session: Session, tokens: readonly string[], reason: AccessRemovedEvent["reason"]) {
    this.callHook("onAccessRemoved", this.options.hooks?.onAccessRemoved, { session, tokens: [...tokens].sort(), reason });
  }

  /* ----------------------------------------------------------------------------------------------
   * Reads
   * -------------------------------------------------------------------------------------------- */

  /** The models a bootstrap sends. */
  eagerModels(): string[] {
    return Object.values(this.schema.meta)
      .filter((m) => this.syncs(m.name) && m.load === "eager")
      .map((m) => m.name);
  }

  /** The models a client loading as `load` holds whole: what its bootstrap sends. */
  /** The models a client with this manifest reads: those whose hash it shares with the server. Null: no manifest (every model). */
  sharedModels(manifest: SchemaManifest | undefined): ReadonlySet<string> | null {
    return manifest ? sharedModels(manifest, this.schema.manifest) : null;
  }

  /** The schema this server serves, and how a client with `manifest` compares (`meta`, the WebSocket `hello`). */
  schemaState(manifest: SchemaManifest | undefined): SchemaState {
    return { schema: this.schema.id, compatibility: manifest ? schemaCompatibility(manifest, this.schema.manifest, this.plan) : "current" };
  }

  private readonly manifests = new Map<string, SchemaManifest>();

  /**
   * The manifest of a schema id: this server's own, one an earlier or later release recorded at setup, or one a client
   * registered (`POST …/schema`). Null when nobody recorded it: the client is answered `SchemaUnknown` and registers it.
   */
  async resolveSchema(id: string): Promise<SchemaManifest | null> {
    if (id === this.schema.id) return this.schema.manifest;
    const known = this.manifests.get(id);
    if (known) return known;
    await this.ready();
    const row = (await this.pool.query(`SELECT models FROM clientdb.schemas WHERE id = $1`, [id])).rows[0];
    if (!row) return null;
    const manifest = row.models as SchemaManifest;
    this.manifests.set(id, manifest);
    return manifest;
  }

  /** Records a manifest under its schema id (refused unless it is model names to hash strings) and returns the id. */
  async registerSchema(manifest: unknown): Promise<string> {
    const entries = manifest && typeof manifest === "object" && !Array.isArray(manifest) ? Object.entries(manifest) : null;
    if (!entries || entries.length > MANIFEST_MODEL_LIMIT || entries.some(([model, hash]) => !/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(model) || typeof hash !== "string" || !/^[0-9a-f]{1,64}$/.test(hash))) {
      throw new RequestError("BadRequest", `models must map at most ${MANIFEST_MODEL_LIMIT} model names to their hashes`);
    }
    const models: SchemaManifest = Object.fromEntries(entries as [string, string][]);
    const id = schemaIdOf(models);
    if (id !== this.schema.id && !this.manifests.has(id)) {
      await this.ready();
      await this.pool.query(`INSERT INTO clientdb.schemas (id, models) VALUES ($1, $2) ON CONFLICT (id) DO NOTHING`, [id, JSON.stringify(models)]);
      this.manifests.set(id, models);
    }
    return id;
  }

  /** Records this release's manifest (setup does too), so every other release's servers resolve its clients' schema id. */
  private recordOwnSchema() {
    return this.pool.query(`INSERT INTO clientdb.schemas (id, models) VALUES ($1, $2) ON CONFLICT (id) DO NOTHING`, [this.schema.id, JSON.stringify(this.schema.manifest)]);
  }

  wholeModels(load: LoadMode): string[] {
    if (load === "lazy") return [];
    if (load === "schema") return this.eagerModels();
    return Object.values(this.schema.meta)
      .filter((m) => this.syncs(m.name))
      .map((m) => m.name);
  }

  /** The session as reported to clients (`meta`, WebSocket `hello` and `session`). */
  sessionState(session: Session): SessionState {
    return {
      viewer: session.viewer === null ? null : { model: this.permissions.viewerModel, id: session.viewer },
      claims: session.claims,
      readOnly: session.readOnly,
    };
  }

  /**
   * Makes sure the viewer's tokens are stored: deltas are logged against the stored set, so a session's tokens are
   * always the stored ones (as of the log), never computed past it.
   */
  private async storeViewer(session: Session): Promise<void> {
    if (session.viewer === null) return;
    const key = `${session.tenant}\u0000${session.viewer}`;
    if (this.storedViewers.has(key)) return;
    await this.withTenant(session.tenant, async (client) => {
      const stored = await client.query(`SELECT 1 AS found FROM clientdb.viewer_tokens WHERE tenant_id = $1 AND viewer_id = $2`, [session.tenant, session.viewer]);
      if (stored.rows.length) return;
      const tokens = await viewerTokens(this.compiled, this.permissions, new PgAccess(client, this.schema, session.tenant, false, this.tables), { id: session.viewer });
      await client.query(`INSERT INTO clientdb.viewer_tokens (tenant_id, viewer_id, tokens) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`, [session.tenant, session.viewer, tokens]);
    });
    this.storedViewers.add(key);
  }

  /**
   * The session's tokens inside the caller's snapshot at `head`: the viewer's stored ones and its claims'. Stored tokens
   * change only with a logged tokens action (or a new plan), so a copy read at another position serves while this
   * process has published past both and no such action for the viewer came after the earlier of the two.
   */
  async sessionTokens(session: Session, client: Queryable, head = Infinity): Promise<string[]> {
    return (await this.heldTokens(session, client, head)).tokens;
  }

  /**
   * `sessionTokens`, with the viewer's stored tokens of kinds with claim filters (`qualified`): whether the session
   * holds the token one gives depends on its claims, so a stream follows them (`StreamState.qualified`).
   */
  private async heldTokens(session: Session, client: Queryable, head = Infinity): Promise<{ readonly tokens: string[]; readonly qualified: readonly string[] }> {
    const own = sessionTokens(session.viewer, session.claims);
    if (session.viewer === null) return { tokens: own.sort(), qualified: [] };
    const viewer = `${session.tenant}\u0000${session.viewer}`;
    const key = `${viewer}\u0000${JSON.stringify(session.claims)}`;
    const published = this.lastPublishedNonce !== null && head <= this.lastPublished;
    const cached = this.tokenCache.get(key);
    const changed = Math.max(this.tokensChangedAt.get(viewer) ?? 0, this.allTokensChangedAt);
    if (cached && published && changed <= Math.min(cached.at, head)) return cached;
    const stored = await client.query(`SELECT tokens FROM clientdb.viewer_tokens WHERE tenant_id = $1 AND viewer_id = $2`, [session.tenant, session.viewer]);
    const read = (stored.rows[0]?.tokens as string[] | undefined) ?? (await viewerTokens(this.compiled, this.permissions, new PgAccess(client, this.schema, session.tenant, false, this.tables), { id: session.viewer }));
    const held = { tokens: heldTokens(own, read).map(internToken), qualified: read.filter(isQualified) };
    if (stored.rows[0] && published) {
      if (this.tokenCache.size >= TOKEN_CACHE_SIZE) this.tokenCache.clear();
      this.tokenCache.set(key, { ...held, at: head });
    }
    return held;
  }

  /**
   * The start of a read in the caller's snapshot, in one round trip: checks the plan the database serves, and returns
   * the head, its position and, for a client resuming from `since`, why it can't (as `resumeProblem`).
   */
  private async readStart(client: Queryable, since?: { position: number; nonce: string } | null): Promise<{ head: number; position: string; problem: { kind: "reset" | "revalidate"; reason: string } | null }> {
    await this.loadServedVersion();
    const row = (
      await client.query(
        `SELECT (SELECT version FROM clientdb.plan WHERE id = 1) AS version, h.head, (SELECT nonce FROM clientdb.log WHERE position = h.head) AS head_nonce,
          (SELECT min(position) FROM clientdb.log) AS oldest, (SELECT nonce FROM clientdb.log WHERE position = $1) AS since_nonce
        FROM clientdb.head h WHERE h.id = 1`,
        [since?.position ?? 0],
      )
    ).rows[0];
    this.assertServedVersion(row.version ?? null);
    const head = Number(row.head);
    const position = formatPosition(head, row.head_nonce ?? "");
    if (since === undefined) return { head, position, problem: null };
    return { head, position, problem: resumeProblemOf(since, head, row.oldest === null ? null : Number(row.oldest), row.since_nonce ?? null) };
  }

  /** The head (inside the caller's snapshot) and its position. */
  private async headPosition(client: Queryable): Promise<{ head: number; position: string }> {
    const row = (await client.query(`SELECT h.head, l.nonce FROM clientdb.head h LEFT JOIN clientdb.log l ON l.position = h.head WHERE h.id = 1`)).rows[0];
    const head = Number(row.head);
    return { head, position: formatPosition(head, row.nonce ?? "") };
  }

  /** A reader for one response of the viewer, in the caller's read-only snapshot (see `Reader`). */
  reader(client: Queryable, session: Session, tokens: readonly string[], stamp: number, delivered?: ReadonlySet<string>): Reader {
    return new Reader({
      schema: this.schema,
      tables: this.tables,
      predicates: this.predicates,
      eagerChildren: (model) => this.eagerChildren.get(model) ?? [],
      client,
      tenantId: session.tenant,
      viewerId: session.viewer,
      tokens: new Set(tokens),
      stamp,
      planHash: this.plan.hash,
      cascadeLimit: this.options.cascadeRowLimit ?? 5_000,
      delivered,
    });
  }

  /** Runs `fn` with a `Reader` for the session over one consistent read-only snapshot, at the head inside it. */
  async withReader<T>(session: Session, fn: (reader: Reader, position: string) => Promise<T>): Promise<T> {
    await this.ready();
    await this.storeViewer(session);
    return this.withTenant(
      session.tenant,
      async (client) => {
        const { head, position } = await this.readStart(client);
        return fn(this.reader(client, session, await this.sessionTokens(session, client, head), head), position);
      },
      "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY",
    );
  }

  private meta(session: Session, position: string, tokens: readonly string[] | null, planHash: string | null | undefined, manifest: SchemaManifest | undefined, bodyLimit: number | undefined): MetaMessage {
    return {
      type: "meta",
      syncId: position,
      ...(tokens ? { tokens } : {}),
      planHash: this.plan.hash,
      ...this.planFor(planHash),
      ...this.serverState(session, manifest, bodyLimit),
    };
  }

  /** The access plan for a client that has `planHash`: nothing when it has the server's. */
  private planFor(planHash: string | null | undefined): { plan?: AccessPlan } {
    return planHash === this.plan.hash ? {} : { plan: this.plan };
  }

  /** The limits a client splits its requests by (`meta`, the WebSocket `hello`). */
  limits(bodyLimit = DEFAULT_BODY_LIMIT): Limits {
    return { loads: PARTIAL_MAX_LOADS, forceSyncIds: FORCE_SYNC_MAX_IDS, bodyBytes: bodyLimit };
  }

  /** What a client checks itself against: the schema, its session and the server's limits (`meta`, the WebSocket `hello`). */
  serverState(session: Session, manifest: SchemaManifest | undefined, bodyLimit?: number): ServerState {
    return { ...this.schemaState(manifest), ...this.sessionState(session), limits: this.limits(bodyLimit) };
  }

  /**
   * Streams a bootstrap: meta (position, tokens, plan), then the readable rows of each whole model in batches, then
   * the rows of `eager: true` relations under them, every row they point at (required parents) and the load keys the
   * cascade completes (`covered`). Every row carries the snapshot's head as its stamp.
   */
  async *bootstrap(session: Session, options: BootstrapOptions = {}): AsyncGenerator<BootstrapMessage> {
    const load = options.load ?? "schema";
    assertLoadAllowed(session, load);
    await this.ready();
    if (options.sequenceInline !== false) await this.sequenceNow();
    await this.storeViewer(session);
    const batchSize = options.batchSize ?? 2000;
    const compatible = this.sharedModels(options.manifest);
    const wholeModels = this.wholeModels(load).filter((model) => !compatible || compatible.has(model));
    const models = wholeModels.filter((model) => !options.models || options.models.includes(model));
    // Each page is read in a short transaction of its own, and the connection goes back to the pool before the page is
    // sent: a device that reads slowly, or vanishes without closing, holds no connection and no open transaction.
    // Rows are stamped with the head read first; changes after it reach the device through the log, so a page read
    // later that already shows one of them converges to the same rows.
    let current: PoolClient | null = null;
    const sql: Queryable = {
      query: (text, params) => {
        if (!current) throw new Error("clientdb: bootstrap read outside its transaction");
        return current.query(text, params as unknown[] | undefined);
      },
    };
    const read = async <T>(work: () => Promise<T>): Promise<T> => {
      const client = await this.pool.connect();
      try {
        await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
        await client.query(`SELECT set_config('clientdb.tenant', $1, true)`, [this.tenantScope(session.tenant)]);
        current = client;
        const result = await work();
        await client.query("COMMIT");
        return result;
      } catch (error) {
        await client.query("ROLLBACK").catch(() => {});
        throw error;
      } finally {
        current = null;
        client.release();
      }
    };
    const { head, position, tokens } = await read(async () => {
      const start = await this.readStart(sql);
      return { ...start, tokens: await this.sessionTokens(session, sql, start.head) };
    });
    yield this.meta(session, position, tokens, options.planHash, options.manifest, options.bodyLimit);
    const reader = this.reader(sql, session, tokens, head, new Set(wholeModels));
    const counts = new Map<string, number>();
    const roots: { model: string; ids: string[] }[] = [];
    const parents = new Map<string, Set<string>>();
    for (const model of models) {
      const meta = this.schema.meta[model]!;
      const table = this.tables.sql(model);
      const ids: string[] = [];
      const wantParents = (target: unknown, relation: { readonly target: string }) => {
        if (target == null || wholeModels.includes(relation.target) || !this.syncs(relation.target)) return;
        let wanted = parents.get(relation.target);
        if (!wanted) parents.set(relation.target, (wanted = new Set()));
        wanted.add(String(target));
      };
      const store = this.options.snapshotStore;
      if (store && this.chunkKindsOf(model)) {
        const sent = new Set<string>();
        const out: WireRow[] = [];
        const chunks = await read(() => this.snapshotChunks(sql, store, reader, session.tenant, model, tokens, head));
        for (const chunk of chunks) {
          for (const values of chunk.rows) {
            const id = String(values[meta.fieldIndex.id!]);
            if (sent.has(id)) continue;
            sent.add(id);
            ids.push(id);
            for (const relation of Object.values(meta.forward)) wantParents(values[meta.fieldIndex[relation.fk]!], relation);
            out.push([...values, head]);
            if (out.length >= batchSize) yield { type: "rows", model, rows: out.splice(0) };
          }
        }
        if (out.length) yield { type: "rows", model, rows: out };
        counts.set(model, ids.length);
        roots.push({ model, ids });
        yield { type: "done", model };
        continue;
      }
      let after: string | null = null;
      for (;;) {
        const from: string | null = after;
        const page: ReadRow[] = await read(() => reader.select(model, from === null ? null : (alias, params) => `${table.id(alias)} > $${params.push(from)}::text`, { orderBy: table.id("t"), limit: batchSize }));
        if (page.length === 0) break;
        for (const row of page) {
          ids.push(String(row.row.id));
          for (const relation of Object.values(meta.forward)) wantParents(row.row[relation.fk], relation);
        }
        yield { type: "rows", model, rows: page.map((row) => wireRow(this.schema, row, head)) };
        after = String(page[page.length - 1]!.row.id);
        if (page.length < batchSize) break;
      }
      counts.set(model, ids.length);
      roots.push({ model, ids });
      yield { type: "done", model };
    }
    if (!options.models) {
      await read(async () => {
        await reader.cascade(roots);
        for (const [model, wanted] of parents) await reader.ids(model, [...wanted]);
        await reader.parents();
      });
      const byModel = new Map<string, WireRow[]>();
      for (const row of reader.rows) {
        if (compatible && !compatible.has(row.model)) continue;
        let rows = byModel.get(row.model);
        if (!rows) byModel.set(row.model, (rows = []));
        rows.push(wireRow(this.schema, row, head));
      }
      for (const [model, rows] of byModel) {
        counts.set(model, (counts.get(model) ?? 0) + rows.length);
        for (let index = 0; index < rows.length; index += batchSize) yield { type: "rows", model, rows: rows.slice(index, index + batchSize) };
      }
      if (reader.covered.length) yield { type: "covered", covered: reader.covered };
    }
    this.warnLargeBootstrap(session, counts, load);
    yield { type: "end" };
  }

  /**
   * The token kinds a model's chunks are keyed by (`kinds`: `kind|value` tokens; `exact`: `kind|*` and claim tokens),
   * or null when its rows can't be shared: a read term without exactly one token atom, with an edge, a deny or a
   * comparison with the viewer, or restricted fields.
   */
  private chunkKindsOf(model: string): { readonly kinds: ReadonlySet<string>; readonly exact: ReadonlySet<string> } | null {
    if (this.chunkKinds.has(model)) return this.chunkKinds.get(model)!;
    const access = this.plan.models[model];
    const comparesViewer = (condition: Cond): boolean => {
      if (condition.type === "and" || condition.type === "or") return condition.items.some(comparesViewer);
      return (condition.type === "eq" || condition.type === "ne") && condition.value !== null && typeof condition.value === "object";
    };
    const shareable =
      access !== undefined &&
      Object.keys(access.fields).length === 0 &&
      access.read.every((term) => term.atoms.filter(isTokenAtom).length === 1 && term.atoms.every((atom) => isTokenAtom(atom) || (atom.type === "local" && !comparesViewer(atom.condition))));
    let keyed: { kinds: Set<string>; exact: Set<string> } | null = null;
    if (shareable) {
      keyed = { kinds: new Set(), exact: new Set() };
      for (const term of access.read) {
        for (const atom of term.atoms) {
          if (atom.type === "token" || atom.type === "fkToken" || atom.type === "id") keyed.kinds.add(atom.kind);
          else if (atom.type === "global") keyed.exact.add(`${atom.kind}|*`);
          else if (atom.type === "claim") keyed.exact.add(claimToken(atom.name));
          else if (atom.type === "public") keyed.exact.add("public|*");
          else if (atom.type === "authenticated") keyed.exact.add("authenticated|*");
        }
      }
    }
    this.chunkKinds.set(model, keyed);
    return keyed;
  }

  /**
   * The chunks of `model` under the viewer's tokens, inside the bootstrap's snapshot: a stored chunk serves while no
   * logged action since it was built names its token for the model (row actions by `tokens`, invalidations by
   * theirs) and the log still holds every entry since; others are read again and stored at `head`.
   */
  private async snapshotChunks(client: Queryable, store: SnapshotStore, reader: Reader, tenantId: string, model: string, tokens: readonly string[], head: number): Promise<SnapshotChunk[]> {
    const keyed = this.chunkKindsOf(model)!;
    const named = tokens.filter((token) => keyed.exact.has(token) || keyed.kinds.has(token.slice(0, token.lastIndexOf("|"))));
    const prefix = `${this.plan.hash}/${this.schema.hash}/${tenantId}/${model}/`;
    const stored = await Promise.all(named.map((token) => store.get(prefix + token)));
    const oldest = Math.min(head, ...stored.map((chunk) => chunk?.syncId ?? head));
    /** The last position at which a token's chunk changed (`"*"`: every token's). */
    const changedAt = new Map<string, number>();
    let retainedFrom = 0;
    if (oldest < head) {
      retainedFrom = Number((await client.query(`SELECT coalesce(min(position), 0) AS position FROM clientdb.log`)).rows[0].position);
      const touched = await client.query(
        `SELECT position, action FROM clientdb.log WHERE position > $1 AND position <= $2 AND tenant_id IN ($3, '*') AND (
           (action->>'kind' = 'row' AND action->>'model' = $4)
           OR (action->>'kind' = 'invalidate' AND action->'models' ? $4 AND NOT coalesce((action->>'lazyOnly')::boolean, false))
           OR action->>'kind' = 'plan')`,
        [oldest, head, tenantId, model],
      );
      for (const row of touched.rows) {
        const action = row.action as LogAction;
        const position = Number(row.position);
        const names = action.kind === "row" ? action.tokens : action.kind === "invalidate" && action.tokens !== null ? action.tokens : ["*"];
        for (const name of names) changedAt.set(name, Math.max(changedAt.get(name) ?? 0, position));
      }
    }
    return Promise.all(
      named.map(async (token, index) => {
        const chunk = stored[index];
        const fresh = chunk !== null && chunk !== undefined && (chunk.syncId === head || (retainedFrom > 0 && retainedFrom <= chunk.syncId + 1 && Math.max(changedAt.get(token) ?? 0, changedAt.get("*") ?? 0) <= chunk.syncId));
        if (fresh) {
          this.stats.snapshotHits++;
          return chunk;
        }
        this.stats.snapshotMisses++;
        const rows = await reader.select(model, null, { scope: token });
        const built: SnapshotChunk = { syncId: head, rows: rows.map((read) => wireValues(this.schema, model, read.row)) };
        await store.put(prefix + token, built);
        return built;
      }),
    );
  }

  /** Logs once per viewer when a bootstrap sent more rows than `bootstrapRowWarning`. */
  private warnLargeBootstrap(session: Session, counts: ReadonlyMap<string, number>, load: LoadMode) {
    const limit = this.options.bootstrapRowWarning ?? 20_000;
    if (limit === false) return;
    let total = 0;
    for (const count of counts.values()) total += count;
    if (total <= limit) return;
    const key = `${session.tenant}\u0000${session.viewer ?? ""}`;
    if (this.warnedBootstraps.has(key)) return;
    this.warnedBootstraps.add(key);
    const format = (count: number) => count.toLocaleString("en-US");
    // The models that make up the bulk of it: each with at least a tenth of the rows, and at least the largest.
    const largest = [...counts].filter(([, count]) => count > 0).sort((a, b) => b[1] - a[1]);
    const named = largest.filter(([, count], index) => index === 0 || count * 10 >= total);
    const models = named.map(([model, count]) => `${model}: ${format(count)}`).join(", ");
    console.warn(
      load === "all"
        ? `clientdb: a load: "all" bootstrap for viewer ${session.viewer ?? "(anonymous)"} sent ${format(total)} rows (${models}). ` +
            `Return a smaller load from session() for viewers this large, or raise bootstrapRowWarning.`
        : `clientdb: a bootstrap for viewer ${session.viewer ?? "(anonymous)"} sent ${format(total)} eager rows (${models}). ` + `Make large models lazy, or raise bootstrapRowWarning.`,
    );
  }

  /**
   * Why a client at `since` can't catch up to `head` (inside the caller's snapshot), or null. The log is a contiguous
   * range ending at `head`; `pruneLog` deletes from the oldest on and keeps the entry before the oldest it must keep,
   * so the entry at `since` is there to check its nonce.
   */
  private async resumeProblem(client: Queryable, since: { position: number; nonce: string } | null, head: number): Promise<{ kind: "reset" | "revalidate"; reason: string } | null> {
    if (since === null || since.position > head) return resumeProblemOf(since, head, null, null);
    const row = (await client.query(`SELECT (SELECT min(position) FROM clientdb.log) AS oldest, (SELECT nonce FROM clientdb.log WHERE position = $1) AS since_nonce`, [since.position])).rows[0];
    return resumeProblemOf(since, head, row.oldest === null ? null : Number(row.oldest), row.since_nonce ?? null);
  }

  /** The tenant's log entries with `since < position <= head`, from memory when this process published the range. */
  private async logRange(client: Queryable, tenantId: string, since: number, head: number): Promise<readonly LogEntry[]> {
    const recent = this.recentLog.select(since, head);
    if (recent) return recent;
    const log = await client.query(`SELECT position, nonce, tenant_id, action FROM clientdb.log WHERE position > $1 AND position <= $2 AND tenant_id IN ($3, '*') ORDER BY position`, [since, head, tenantId]);
    return log.rows.map((row) => ({ position: Number(row.position), nonce: row.nonce, tenantId: row.tenant_id, action: row.action as LogAction }));
  }

  /**
   * What brings a client from `since` (null: nothing, a client starting at the head) to `head`: the log range as it
   * receives it (`deliver`), then a tokens delta to the session's current tokens (claims changed between sessions)
   * and a plan action when it evaluates with another plan.
   */
  private async catchUp(client: Queryable, session: Session, state: StreamState, since: number | null, head: number, tokens: readonly string[]): Promise<Delivered> {
    const out: Delivered = { actions: [], confirmed: [] };
    if (since !== null) {
      const entries = this.recentLog.selectFor(since, head, session.tenant, session.viewer, state.walk) ?? (await this.logRange(client, session.tenant, since, head));
      deliver(this.schema, this.plan, entries, state, out);
    }
    const current = new Set(tokens);
    const add = tokens.filter((token) => !state.walk.has(token));
    const remove = [...state.walk].filter((token) => !current.has(token)).sort();
    if (add.length || remove.length) {
      out.actions.push({ type: "tokens", add, remove });
      state.walk.clear();
      for (const token of tokens) state.walk.add(internToken(token));
      const lostClaims = remove.filter((token) => token.startsWith("claim:"));
      const lostRules = remove.filter((token) => !lostClaims.includes(token));
      if (lostClaims.length) this.accessRemoved(session, lostClaims, "claim");
      if (lostRules.length) this.accessRemoved(session, lostRules, "rules");
    }
    if (state.planHash !== this.plan.hash) {
      out.actions.push({ type: "plan", hash: this.plan.hash });
      state.planHash = this.plan.hash;
    }
    return out;
  }

  /**
   * Connects a live client. Resuming (`since`) from a position the server never issued throws `ResetRequired`; from one
   * it pruned past, `RevalidateRequired`. A load mode beyond the session's throws `NotAllowedError`.
   */
  async connect(options: ConnectOptions): Promise<Connection> {
    assertLoadAllowed(options.session, options.load ?? "schema");
    await this.ready();
    await this.storeViewer(options.session);
    const connection = new Connection(this as unknown as SyncEngine, options);
    this.connections.add(connection);
    this.fanout.add(connection);
    let problem: { kind: "reset" | "revalidate"; reason: string } | null = null;
    let failure: { error: unknown } | null = null;
    await connection.enqueue(async () => {
      const session = connection.session;
      let client: PoolClient | null = null;
      try {
        client = await this.pool.connect();
        await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
        await client.query(`SELECT set_config('clientdb.tenant', $1, true)`, [this.tenantScope(session.tenant)]);
        const since = options.since == null ? null : parsePosition(options.since);
        const start = await this.readStart(client, options.since == null ? undefined : since);
        const { head, position } = start;
        problem = start.problem;
        if (problem) {
          await client.query("COMMIT");
          return;
        }
        const { tokens, qualified } = await this.heldTokens(session, client, head);
        connection.stream.qualified = qualifiedByToken(qualified);
        if (since) for (const token of options.knownTokens ?? []) connection.stream.walk.add(internToken(token));
        const caught = await this.catchUp(client, session, connection.stream, since?.position ?? null, head, tokens);
        connection.cursor = head;
        connection.position = position;
        connection.reindex();
        this.fanout.routed(connection);
        await client.query("COMMIT");
        const plan = options.planHash !== this.plan.hash ? { plan: this.plan } : {};
        connection.send({ syncId: position, actions: caught.actions, confirmed: caught.confirmed, ...plan });
      } catch (error) {
        await client?.query("ROLLBACK").catch(() => {});
        failure = { error };
      } finally {
        client?.release();
      }
    });
    if (failure) {
      connection.close();
      throw (failure as { error: unknown }).error;
    }
    if (problem) {
      connection.close();
      const { kind, reason } = problem as { kind: "reset" | "revalidate"; reason: string };
      throw kind === "reset" ? new ResetRequired(reason) : new RevalidateRequired(reason);
    }
    return connection;
  }

  /**
   * What `replay.addresses` received in the log after `replay.sinceStamp`, through `through`, for a viewer whose tokens
   * were `replay.tokens` then; `actions` null when the log was pruned past `sinceStamp`.
   */
  async replay(session: Session, clientIds: ReadonlySet<string>, replay: Replay, through: number): Promise<ReplayResult> {
    if (replay.sinceStamp >= through) return { id: replay.id, stamp: through, actions: [] };
    return this.withTenant(
      session.tenant,
      async (client) => {
        const oldest = (await client.query(`SELECT min(position) AS oldest FROM clientdb.log`)).rows[0].oldest;
        if (oldest === null || Number(oldest) > replay.sinceStamp + 1) return { id: replay.id, stamp: through, actions: null };
        const state: StreamState = { tenantId: session.tenant, viewerId: session.viewer, clientIds, walk: new Set(replay.tokens), interest: new Set(replay.addresses), planHash: this.plan.hash };
        const out: Delivered = { actions: [], confirmed: [] };
        deliver(this.schema, this.plan, await this.logRange(client, session.tenant, replay.sinceStamp, through), state, out);
        return { id: replay.id, stamp: through, actions: out.actions };
      },
      "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY",
    );
  }

  /**
   * HTTP pull (socket-free mode): optional pushes first, inline draining, then a streamed catch-up from `since`.
   * Messages: `meta`, `actions` chunks, `replay` answers, `end` (with sync id, confirmations, rejections), or
   * `revalidate` / `reset` when the server can't catch the client up (see `RevalidateRequired`, `ResetRequired`); its
   * pushes are then refused unapplied, to be sent again from the new position. A load mode beyond the session's
   * throws `NotAllowedError` before anything is applied.
   */
  async *pull(input: {
    session: Session;
    /** The client's load mode (default `"schema"`): see `ConnectOptions.load`. */
    load?: LoadMode;
    clientId: string;
    since: string;
    knownTokens: readonly string[];
    planHash?: string | null;
    clientIds?: readonly string[];
    interest?: readonly string[];
    /** See `ConnectOptions.manifest`. */
    manifest?: SchemaManifest;
    replays?: readonly Replay[];
    pending?: readonly string[];
    transactions?: readonly WireTransaction[];
    sequenceInline?: boolean;
    chunkSize?: number;
    /** See `BootstrapOptions.bodyLimit`. */
    bodyLimit?: number;
  }): AsyncGenerator<PullMessage> {
    const load = input.load ?? "schema";
    assertLoadAllowed(input.session, load);
    await this.ready();
    await this.storeViewer(input.session);
    const rejected: TransactionRejection[] = [];
    const clientIds = new Set([input.clientId, ...(input.clientIds ?? [])]);
    const since = parsePosition(input.since);
    if (input.transactions?.length) {
      // A client the server can't catch up loads afresh (or revalidates) and sends again: refuse its transactions unapplied.
      const behind = await this.withTenant(input.session.tenant, async (client) => this.resumeProblem(client, since, (await this.headPosition(client)).head), "BEGIN READ ONLY");
      if (behind) {
        yield { type: behind.kind, reason: behind.reason };
        return;
      }
    }
    for (const tx of input.transactions ?? []) {
      clientIds.add(tx.clientId);
      const result = await this.mutate({ session: input.session, clientId: tx.clientId || input.clientId, manifest: input.manifest }, tx);
      if (!result.ok) rejected.push(result.rejection);
    }
    if (input.sequenceInline !== false) await this.sequenceNow();
    const client = await this.pool.connect();
    let committed = false;
    try {
      await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
      await client.query(`SELECT set_config('clientdb.tenant', $1, true)`, [this.tenantScope(input.session.tenant)]);
      const { head, position, problem } = await this.readStart(client, since);
      if (problem || since === null) {
        await client.query("COMMIT");
        committed = true;
        yield { type: problem?.kind ?? "reset", reason: problem?.reason ?? "" };
        return;
      }
      const { tokens, qualified } = await this.heldTokens(input.session, client, head);
      // Without tokens: the client gets changes to its own (`knownTokens`) as actions. Sent after the commit, like the
      // rest: a client that stops reading never holds the transaction.
      const meta = this.meta(input.session, position, null, input.planHash, input.manifest, input.bodyLimit);
      const state: StreamState = {
        tenantId: input.session.tenant,
        viewerId: input.session.viewer,
        clientIds,
        walk: new Set(input.knownTokens),
        interest: input.interest ? new Set(input.interest) : null,
        models: this.sharedModels(input.manifest),
        planHash: input.planHash ?? null,
        qualified: qualifiedByToken(qualified),
      };
      const { actions, confirmed } = await this.catchUp(client, input.session, state, since.position, head, tokens);
      const pending = [...(input.pending ?? []), ...(input.transactions ?? []).map((tx) => tx.clientTransactionId)];
      if (pending.length) {
        // Applied and drained (its confirmation marker is no longer queued): its effects are at or below head.
        const done = await client.query(
          `SELECT t.client_transaction_id FROM clientdb.transactions t WHERE t.tenant_id = $1 AND t.client_id = ANY($2) AND t.client_transaction_id = ANY($3)
           AND NOT EXISTS (SELECT 1 FROM clientdb.changes c WHERE c.client_id = t.client_id AND c.client_transaction_id = t.client_transaction_id)`,
          [input.session.tenant, [...clientIds], pending],
        );
        for (const row of done.rows) if (!confirmed.includes(row.client_transaction_id)) confirmed.push(row.client_transaction_id);
      }
      const replays: ReplayResult[] = [];
      for (const replay of input.replays ?? []) {
        if (replay.sinceStamp >= head) {
          replays.push({ id: replay.id, stamp: head, actions: [] });
          continue;
        }
        const oldest = (await client.query(`SELECT min(position) AS oldest FROM clientdb.log`)).rows[0].oldest;
        if (oldest === null || Number(oldest) > replay.sinceStamp + 1) {
          replays.push({ id: replay.id, stamp: head, actions: null });
          continue;
        }
        const replayState: StreamState = { ...state, walk: new Set(replay.tokens), interest: new Set(replay.addresses), planHash: this.plan.hash, qualified: qualifiedByToken(qualified) };
        const out: Delivered = { actions: [], confirmed: [] };
        deliver(this.schema, this.plan, await this.logRange(client, input.session.tenant, replay.sinceStamp, head), replayState, out);
        replays.push({ id: replay.id, stamp: head, actions: out.actions });
      }
      await client.query("COMMIT");
      committed = true;
      yield meta;
      const size = input.chunkSize ?? 1000;
      for (let i = 0; i < actions.length; i += size) yield { type: "actions", actions: actions.slice(i, i + size) };
      for (const replay of replays) yield { type: "replay", ...replay };
      yield { type: "end", syncId: position, confirmed: confirmed.filter((id) => !rejected.some((r) => r.clientTransactionId === id)), rejected };
    } finally {
      // Also when the consumer stops reading: a closed response ends the generator at a `yield`, mid-transaction.
      if (!committed) await client.query("ROLLBACK").catch(() => {});
      client.release();
    }
  }

  /** HTTP push: applies transactions (idempotent per client and transaction id), then drains inline. */
  async push(input: { session: Session; clientId: string; transactions: readonly WireTransaction[]; manifest?: SchemaManifest; sequenceInline?: boolean }): Promise<PushResult[]> {
    const results: PushResult[] = [];
    for (const tx of input.transactions) {
      const result = await this.mutate({ session: input.session, clientId: tx.clientId || input.clientId, manifest: input.manifest }, tx);
      results.push(result.ok ? { clientTransactionId: tx.clientTransactionId, status: result.duplicate ? "duplicate" : "ok" } : { clientTransactionId: tx.clientTransactionId, status: "rejected", rejection: result.rejection });
    }
    if (input.sequenceInline !== false) await this.sequenceNow();
    return results;
  }

  disconnect(connection: Connection) {
    this.connections.delete(connection);
    this.fanout.remove(connection);
  }

  /**
   * Rows of a model the viewer reads: `field = key` for one of the model's load keys (`id`, unique fields, foreign
   * keys), or all rows when `field` is null, with the rows of their `eager: true` relations and every row they point
   * at. Loads by other fields are ignored. A session with `load: "lazy"` may not load a whole model (`NotAllowedError`).
   */
  async partial(session: Session, model: string, field: string | null, key: unknown): Promise<LoadResult> {
    return this.partialMany(session, [{ model, field, key }]);
  }

  /**
   * `partial` for several loads at once (a client's reads in one tick): one snapshot, rows deduplicated, one
   * cascade row limit. `covered` lists every load key the answer completes, the requested ones included.
   */
  async partialMany(session: Session, loads: readonly LoadKey[], options: ReadOptions = {}): Promise<LoadResult> {
    this.assertWholeAllowed(session, loads);
    if (options.sequenceInline !== false) await this.sequenceNow();
    return this.withReader(session, async (reader) => {
      await reader.load(loads);
      return { ...(await reader.result()), ...this.planFor(options.planHash) };
    });
  }

  private assertWholeAllowed(session: Session, loads: readonly LoadKey[]) {
    if (session.load !== "lazy") return;
    const whole = loads.find((load) => load.field === null);
    if (whole) throw new NotAllowedError("load", `this session loads lazily (load: "lazy" in session()), so it can't load every ${whole.model} at once: read rows by id, a unique field or a relation, or query`);
  }

  /**
   * One page of a server query (`POST …/query`): rows of `request.model` the viewer may read that match
   * `where`, in order, at most `limit`, after `after`; with the rows of their `eager: true` relations. The
   * model's `query` rules say which fields and operators `where` may use and the largest `limit`; a request
   * outside them throws a `RequestError`.
   */
  async query(session: Session, request: QueryRequest, options: ReadOptions = {}): Promise<QueryResult> {
    const query = this.checkQuery(request);
    if (options.sequenceInline !== false) await this.sequenceNow();
    return this.withReader(session, async (reader) => {
      const { ids, cursor } = await reader.query(request.model, query);
      return { ...(await reader.result()), ...this.planFor(options.planHash), ids, cursor };
    });
  }

  /**
   * Revalidation (`POST …/revalidate`): every item read again at one position, with the viewer's tokens. An item whose
   * rows hash to the client's digest is answered `same`; otherwise with its rows and every row they point at.
   */
  async revalidate(session: Session, request: RevalidateRequest, options: ReadOptions = {}): Promise<RevalidateResult> {
    const items = this.checkRevalidate(session, request);
    if (options.sequenceInline !== false) await this.sequenceNow();
    return this.withReader(session, async (reader, position) => {
      const answers: RevalidateAnswer[] = [];
      for (const [index, item] of items.entries()) {
        const from = reader.rows.length;
        const coveredFrom = reader.covered.length;
        let removed: string[] | undefined;
        if ("key" in item) await reader.load([item.key]);
        else if ("ids" in item) removed = await reader.ids(item.ids.model, item.ids.ids);
        else {
          if ("token" in item) await reader.tokenScope(item.token, item.models, item.heldBefore ?? null);
          else await reader.subtree(item.subtree.model, item.subtree.id, item.models);
          // Rows a token grants (or a subtree brings) come with their eager-relation cascade, as a bootstrap's do.
          const roots = new Map<string, string[]>();
          for (const read of reader.rows.slice(from)) {
            const ids = roots.get(read.model);
            if (ids) ids.push(String(read.row.id));
            else roots.set(read.model, [String(read.row.id)]);
          }
          await reader.cascade([...roots].map(([model, ids]) => ({ model, ids })));
        }
        const own = reader.rows.length;
        const digest = request.digests?.[String(index)];
        const model = "key" in item ? item.key.model : "ids" in item ? item.ids.model : null;
        if (digest !== undefined && model !== null && digest === this.digest(reader.rows.slice(from, own).filter((read) => read.model === model))) {
          reader.forget(from);
          reader.covered.splice(coveredFrom);
          answers.push({ same: true });
          continue;
        }
        await reader.parents();
        answers.push({ actions: reader.actionsFrom(from), ...(removed?.length ? { removed } : {}) });
      }
      const covered = reader.covered.length ? { covered: reader.covered } : {};
      return { stamp: reader.options.stamp, syncId: position, tokens: [...reader.options.tokens].sort(), planHash: this.plan.hash, ...this.planFor(options.planHash), items: answers, ...covered };
    });
  }

  /** The digest of rows as the viewer reads them (`@clientdb/core` `Digest`). */
  private digest(rows: readonly ReadRow[]): string {
    const digest = new Digest();
    for (const read of rows) {
      const meta = this.schema.meta[read.model]!;
      digest.add(read.model, String(read.row.id), canonicalRow(meta.fieldNames, wireValues(this.schema, read.model, read.row), read.hidden));
    }
    return digest.toString();
  }

  private checkRevalidate(session: Session, request: RevalidateRequest): readonly RevalidateItem[] {
    if (typeof request !== "object" || request === null || !Array.isArray(request.items)) throw new RequestError("BadRequest", "the body must be { items, digests? }");
    const models = (list: unknown) => {
      if (!Array.isArray(list) || list.some((model) => typeof model !== "string" || !this.syncs(model))) throw new RequestError("BadRequest", "models must list synced models");
    };
    for (const item of request.items as readonly RevalidateItem[]) {
      if (typeof item !== "object" || item === null) throw new RequestError("BadRequest", "every item must be an object");
      if ("key" in item) {
        const key = item.key;
        if (!key || typeof key.model !== "string" || !this.syncs(key.model)) throw new RequestError("BadRequest", `Unknown model ${JSON.stringify(key?.model)}`);
        this.assertWholeAllowed(session, [key]);
      } else if ("ids" in item) {
        const { model, ids } = item.ids ?? ({} as { model?: unknown; ids?: unknown });
        if (typeof model !== "string" || !this.syncs(model)) throw new RequestError("BadRequest", `Unknown model ${JSON.stringify(model)}`);
        if (!Array.isArray(ids) || ids.some((id) => typeof id !== "string")) throw new RequestError("BadRequest", "ids must be a list of row ids");
      } else if ("token" in item) {
        if (typeof item.token !== "string") throw new RequestError("BadRequest", "token must be a string");
        if (item.heldBefore !== undefined && (!Array.isArray(item.heldBefore) || item.heldBefore.some((token) => typeof token !== "string"))) throw new RequestError("BadRequest", "heldBefore must be a list of tokens");
        models(item.models);
        if (session.load === "lazy") throw new NotAllowedError("load", `this session loads lazily (load: "lazy" in session()), so it can't load what a token grants at once`);
      } else if ("subtree" in item) {
        if (!item.subtree || typeof item.subtree.model !== "string" || !this.syncs(item.subtree.model) || typeof item.subtree.id !== "string") throw new RequestError("BadRequest", "subtree must name a synced model and a row id");
        models(item.models);
      } else throw new RequestError("BadRequest", "an item is one of { key }, { ids }, { token, models } or { subtree, models }");
    }
    return request.items;
  }

  /**
   * Reads rows again by id (`POST …/force-sync`): the requested rows and their eager-relation cascade as the viewer
   * reads them now, a revalidation of those roots; `missing` lists the requested ids it doesn't return (missing and
   * hidden alike). Needs `forceSync: true` on the session (`NotAllowedError`); at most `FORCE_SYNC_MAX_IDS` ids.
   */
  async forceSync(session: Session, request: ForceSyncRequest, options: ReadOptions = {}): Promise<ForceSyncResult> {
    if (!session.forceSync) throw new NotAllowedError("forceSync", "this session may not force sync rows: return forceSync: true from session() for the sessions that may");
    const { model, ids } = this.checkForceSync(request);
    if (options.sequenceInline !== false) await this.sequenceNow();
    return this.withReader(session, async (reader) => {
      await reader.load(ids.map((id) => ({ model, field: "id", key: id })));
      const held = new Set(reader.rows.filter((read) => read.model === model).map((read) => String(read.row.id)));
      return { ...(await reader.result()), ...this.planFor(options.planHash), missing: ids.filter((id) => !held.has(id)) };
    });
  }

  private checkForceSync(request: ForceSyncRequest): { model: string; ids: string[] } {
    if (typeof request !== "object" || request === null) throw new RequestError("BadRequest", "the body must be { model, ids }");
    const { model, ids } = request;
    if (typeof model !== "string" || !this.syncs(model)) throw new RequestError("BadRequest", `Unknown model ${JSON.stringify(model)}`);
    if (!Array.isArray(ids) || ids.length === 0 || ids.some((id) => typeof id !== "string" || id === "")) throw new RequestError("BadRequest", "ids must be a non-empty list of row ids");
    if (ids.length > FORCE_SYNC_MAX_IDS) throw new RequestError("BadRequest", `forceSync takes at most ${FORCE_SYNC_MAX_IDS} ids, not ${ids.length}`);
    return { model, ids: [...new Set(ids as string[])] };
  }

  private checkQuery(request: QueryRequest): TableQuery {
    if (typeof request !== "object" || request === null) throw new RequestError("BadRequest", "the body must be a query: { model, where, orderBy, limit, after }");
    const { model, where, orderBy, limit, after } = request;
    const meta = typeof model === "string" && this.syncs(model) ? this.schema.meta[model] : undefined;
    if (!meta) throw new RequestError("BadRequest", `Unknown model ${JSON.stringify(model)}`);
    const rules = this.permissions.query(model);
    if (!rules) throw new RequestError("Forbidden", `${model} can't be queried: add \`query: { fields, maxLimit }\` to defineModelRules(schema, "${model}", …)`);
    if (!Number.isInteger(limit) || limit < 1) throw new RequestError("BadRequest", `limit must be a positive integer`);
    if (limit > rules.maxLimit) throw new RequestError("BadRequest", `limit ${limit} is over ${model}'s query.maxLimit (${rules.maxLimit})`);
    if (!Array.isArray(where)) throw new RequestError("BadRequest", "where must be a list of conditions");
    const clauses: readonly QueryClause[] = where;
    for (const clause of clauses) {
      try {
        validateClause(meta, clause);
      } catch (error) {
        throw new RequestError("BadRequest", error instanceof Error ? error.message : String(error));
      }
    }
    for (const condition of clauseConditions(clauses)) {
      const allowed = rules.fields[condition.field];
      if (!allowed) throw new RequestError("Forbidden", `${model}.${condition.field} isn't queryable: list it in ${model}'s query.fields`);
      if (!allowed.includes(condition.op)) throw new RequestError("Forbidden", `"${condition.op}" on ${model}.${condition.field} isn't allowed: its query.fields allow ${allowed.map((op) => `"${op}"`).join(", ")}`);
    }
    if (orderBy !== null && orderBy !== undefined) {
      const [field, direction] = Array.isArray(orderBy) ? orderBy : [];
      const kind = typeof field === "string" ? meta.fields[field]?.kind : undefined;
      if (!kind || !isOrderable(kind)) throw new RequestError("BadRequest", `can't order ${model} by ${JSON.stringify(field)}`);
      if (meta.restrictedFields.includes(field as string)) throw new RequestError("Forbidden", `${model}.${field} is restricted, so queries can't order by it`);
      if (direction !== "asc" && direction !== "desc") throw new RequestError("BadRequest", `orderBy direction must be "asc" or "desc"`);
    }
    if (after !== null && after !== undefined) {
      if (typeof after !== "object" || typeof after.id !== "string") throw new RequestError("BadRequest", "after must be a cursor from a previous page: { value, id }");
      try {
        assertFieldValue(meta, orderBy ? orderBy[0] : "id", orderBy ? after.value : after.id, orderBy !== null && orderBy !== undefined);
      } catch (error) {
        throw new RequestError("BadRequest", error instanceof Error ? error.message : String(error));
      }
    }
    return { where: clauses, orderBy: orderBy ?? null, after: after ?? null, limit };
  }

  /* ----------------------------------------------------------------------------------------------
   * Writes
   * -------------------------------------------------------------------------------------------- */

  /**
   * Applies one client transaction for the session (idempotent per client and transaction id). A read-only
   * session's transactions are refused (`ReadOnly`) before anything is read or written. `system` skips every
   * permission check (seeding, server jobs). The capture triggers record its writes; a client transaction also queues
   * its confirmation marker after them, so the confirmation reaches the client with (or after) its effects.
   */
  async mutate(
    input: { readonly session: Session; readonly clientId: string | null; readonly manifest?: SchemaManifest },
    tx: WireTransaction,
    system = false,
  ): Promise<{ ok: true; duplicate?: boolean } | { ok: false; rejection: TransactionRejection }> {
    const { session, clientId } = input;
    const refuse = (code: RejectionCode, message: string, at: TxWriter["at"], failedBranches: readonly string[] = []) => {
      const first = tx.operations[0];
      this.callHook("onWriteRejected", this.options.hooks?.onWriteRejected, {
        session,
        code,
        model: at ? at.model : first ? operationModel(first) : null,
        operation: at ? at.operation : (first?.type ?? null),
        failedBranches,
      });
      return { ok: false as const, rejection: { clientTransactionId: tx.clientTransactionId, code, message } };
    };
    this.tenantScope(session.tenant);
    if (session.readOnly && !system) return refuse("ReadOnly", session.viewer === null ? "anonymous sessions are read-only" : "this session is read-only", null);
    const shared = system ? null : this.sharedModels(input.manifest);
    if (shared) {
      const written = tx.operations.flatMap((op) => (op.type === "restore" ? op.rows.map((row) => row.model) : [op.model]));
      const outdated = written.find((model) => !shared.has(model));
      if (outdated !== undefined) return refuse("SchemaOutdated", `${outdated} isn't the same model on the server as in this client: reload to write it`, null);
    }
    await this.ready();
    const beforeCommit = clientId && !system ? this.options.beforeCommit : undefined;
    for (let attempt = 0; ; attempt++) {
      let writer: TxWriter | null = null;
      let afterCommit: (() => void | Promise<void>)[] = [];
      try {
        await this.loadServedVersion();
        const outcome = await this.runTransaction(async (sql, transaction) => {
          afterCommit = [];
          // The queue is empty when every id it handed out was drained (as the capture trigger reads it).
          const scoped = await sql.query(
            `SELECT set_config('clientdb.tenant', $1, true), (SELECT version FROM clientdb.plan WHERE id = 1) AS version,
              (SELECT CASE WHEN is_called THEN last_value ELSE 0 END FROM clientdb.changes_id_seq) <= (SELECT drained FROM clientdb.head WHERE id = 1) AS queue_empty`,
            [session.tenant],
          );
          this.assertServedVersion(scoped.rows[0]!.version);
          if (clientId && !system) {
            // Idempotency: a client resending after a reconnect must not apply a transaction twice.
            const fresh = await sql.query(
              `INSERT INTO clientdb.transactions (tenant_id, client_id, client_transaction_id, head) SELECT $1, $2, $3, head FROM clientdb.head WHERE id = 1 ON CONFLICT DO NOTHING RETURNING 1 AS fresh`,
              [session.tenant, clientId, tx.clientTransactionId],
            );
            if (fresh.rows.length === 0) throw new Finished({ ok: true, duplicate: true });
            // Its id isn't kept: either it is new, or it was applied before `pruneTransactions` deleted it. Read after the insert,
            // so a prune that deleted the id has committed its horizon too.
            const horizon = Number((await sql.query(`SELECT transactions_horizon FROM clientdb.head WHERE id = 1`)).rows[0]!.transactions_horizon);
            const base = parsePosition(tx.baseSyncId);
            if (horizon > 0 && (base === null || base.position < horizon)) {
              throw new Finished(refuse("Stale", "the server may have applied this transaction already and no longer keeps its id (retention.transactions); it was not applied again", null));
            }
          }
          writer = new TxWriter(this as unknown as SyncEngine, new PgAccess(sql, this.schema, session.tenant, true, this.tables), session, system);
          for (const op of tx.operations) await writer.apply(op);
          if (beforeCommit && writer.writes.length) {
            await beforeCommit.call(this.options, new WriteList(writer.writes), {
              viewer: { id: session.viewer, claims: session.claims },
              session,
              clientId: clientId!,
              transactionId: tx.clientTransactionId,
              transaction,
              sql,
              afterCommit: (work) => {
                afterCommit.push(work);
              },
            });
          }
          if (clientId && !system) {
            await sql.query(`INSERT INTO clientdb.changes (tenant_id, client_id, client_transaction_id) VALUES ($1, $2, $3)`, [session.tenant, clientId, tx.clientTransactionId]);
            // As the capture trigger: only a queue that was empty when the transaction began needs waking.
            if (scoped.rows[0]!.queue_empty) await sql.query(`SELECT 1 AS notified FROM (SELECT pg_notify('clientdb_changes', '')) AS notify`);
          }
          return { ok: true } as const;
        });
        this.wake();
        for (const work of afterCommit) {
          try {
            await work();
          } catch (error) {
            console.error(`clientdb: afterCommit work of transaction ${tx.clientTransactionId} failed`, error);
          }
        }
        return outcome;
      } catch (error) {
        if (error instanceof Finished) return error.result;
        const failed = writer as TxWriter | null;
        // Already in the app's words (`validate`, `beforeCommit`): sent as they are.
        if (error instanceof TransactionRejected) return refuse(error.code, error.message, failed?.at ?? null);
        if (error instanceof Rejection) return refuse(error.code, this.worded(error.code, error.message, failed?.at ?? null), failed?.at ?? null, error.failedBranches);
        const code = (error as { code?: string }).code;
        if (code && RETRYABLE.has(code) && attempt < 5) continue;
        if (error instanceof Unavailable) throw error;
        // Whether a lost COMMIT applied is unknown: the resend is deduplicated by its transaction id.
        if (isTransient(error)) throw new Unavailable(`the database failed applying transaction ${tx.clientTransactionId}; retry`, { cause: error });
        const refused = databaseRefusal(error);
        if (!refused) console.error(`clientdb: transaction ${tx.clientTransactionId} failed`, error);
        const at = failed?.at ?? null;
        const where = at?.model ? ` (${at.operation} ${at.model})` : "";
        if (code === "23505") {
          const violation = error as { constraint?: unknown; detail?: unknown };
          const key = (await this.uniqueKeyOf(violation.constraint).catch(() => null)) ?? (at?.model ? this.uniqueKeyFromDetail(at.model, violation.detail) : null);
          const message = key ? this.options.messages?.conflict?.[key.model as never]?.[key.key as never] : undefined;
          if (message) return refuse("Conflict", message, at);
        }
        const refusal = refused?.code ?? "Validation";
        return refuse(refusal, this.worded(refusal, `${refused?.message ?? "the server couldn't apply this transaction"}${where}`, at), at);
      }
    }
  }

  /** A refusal in the app's words (`messages`), when it has some for it. */
  private worded(code: TransactionRejection["code"], message: string, at: TxWriter["at"]): string {
    const messages = this.options.messages;
    if (!messages) return message;
    if (code === "Forbidden" && at?.model) {
      const operation: RefusedOperation = at.operation === "unarchive" ? "archive" : at.operation === "restore" ? "create" : at.operation;
      const specific = messages.forbidden?.[at.model as never]?.[operation];
      if (specific) return specific;
    }
    if (code === "Forbidden" || code === "Conflict" || code === "Validation" || code === "NotFound") return messages.fallback?.[code] ?? message;
    return message;
  }

  private uniqueKeys = new Map<string, Promise<{ model: string; key: string } | null>>();

  /**
   * The model and unique key behind a unique index, from Postgres's catalog (its table and columns), mapped through the
   * schema's storage: names of indexes never matter. Cached per process.
   */
  private uniqueKeyOf(index: unknown): Promise<{ model: string; key: string } | null> {
    if (typeof index !== "string" || !index) return Promise.resolve(null);
    let found = this.uniqueKeys.get(index);
    if (!found) {
      found = (async () => {
        const result = await this.pool.query(
          `SELECT t.relname::text AS table, array_agg(a.attname::text ORDER BY k.position) AS columns
             FROM pg_class i
             JOIN pg_index x ON x.indexrelid = i.oid AND x.indisunique
             JOIN pg_class t ON t.oid = x.indrelid
             CROSS JOIN LATERAL unnest(x.indkey::int2[]) WITH ORDINALITY AS k(attnum, position)
             JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = k.attnum
            WHERE i.relname = $1
            GROUP BY t.relname`,
          [index],
        );
        for (const row of result.rows as { table: string; columns: string[] }[]) {
          for (const meta of Object.values(this.schema.meta)) {
            const sql = this.tables.sql(meta.name);
            if (unquoted(sql.table) !== row.table) continue;
            const fields = row.columns.map((column) => meta.fieldNames.find((field) => sql.storedColumn(field) === column)).filter((field): field is string => field !== undefined);
            const declared = meta.uniqueKeys.find((key) => key.length === fields.length && key.every((field) => fields.includes(field)));
            return { model: meta.name, key: (declared ?? fields).join(",") };
          }
        }
        return null;
      })();
      this.uniqueKeys.set(index, found);
    }
    return found;
  }

  /**
   * The unique key of `model` whose columns Postgres's detail names (`Key (a, b)=(…) already exists.`), for drivers that
   * don't report the index: the statement that failed wrote `model`.
   */
  private uniqueKeyFromDetail(model: string, detail: unknown): { model: string; key: string } | null {
    const listed = typeof detail === "string" ? /^Key \((.+?)\)=\(/.exec(detail)?.[1] : undefined;
    if (!listed || !this.schema.meta[model]) return null;
    const columns = [...listed.matchAll(/"((?:[^"]|"")+)"|([^,\s]+)/g)].map((match) => (match[1] ?? match[2]!).replaceAll('""', '"'));
    const meta = this.schema.meta[model]!;
    const sql = this.tables.sql(model);
    const fields = columns.map((column) => meta.fieldNames.find((field) => sql.storedColumn(field) === column)).filter((field): field is string => field !== undefined);
    const declared = meta.uniqueKeys.find((key) => key.length === fields.length && key.every((field) => fields.includes(field)));
    return declared ? { model, key: declared.join(",") } : null;
  }

  /** A transaction for a client's change: the app's runner (`transaction`), or one on the engine's pool. */
  private runTransaction<R>(work: (sql: SqlExecutor, transaction: unknown) => Promise<R>): Promise<R> {
    if (this.options.transaction) return this.options.transaction(work) as Promise<R>;
    return (async () => {
      const client = await this.pool.connect();
      try {
        await client.query("BEGIN");
        const result = await work(client, client);
        await client.query("COMMIT");
        return result;
      } catch (error) {
        await client.query("ROLLBACK").catch(() => {});
        throw error;
      } finally {
        client.release();
      }
    })();
  }

  /** Applies operations without permission checks (seeding, migrations, server jobs). `tenant` defaults to `"default"`. */
  async systemWrite(operations: readonly Operation[], options: { tenant?: string } = {}): Promise<void> {
    const result = await this.mutate({ session: systemSession(options.tenant ?? DEFAULT_TENANT), clientId: null }, { clientId: "system", clientTransactionId: `system-${Date.now()}`, operations }, true);
    if (!result.ok) throw new Error(`${result.rejection.code}: ${result.rejection.message}`);
  }

  /**
   * Applies `retention`: deletes sync-log entries older than `retention.log`, transaction ids older than
   * `retention.transactions`, and rows archived longer than `retention.archived` (system deletes that sync). `start()`
   * runs it hourly; call it from a cron job on deployments without a long-running process.
   */
  async prune(): Promise<PruneResult> {
    await this.pruning;
    this.lastPrune = Date.now();
    const { log, archived } = this.retention;
    const publishedThrough = this.running ? this.lastPublished : null;
    const logEntries = await pruneLog(this as unknown as SyncEngine, log, publishedThrough);
    const transactions = await pruneTransactions(this as unknown as SyncEngine, this.retention.transactions);
    const purged = archived === null ? { archived: {}, archivedKept: {} } : await purgeArchived(this as unknown as SyncEngine, archived);
    return { logEntries, transactions, ...purged };
  }

  /** Applies pending migrations, then setup (see `migrations.ts`). */
  async migrate() {
    const { runMigrations } = await import("./migrations");
    return this.withDirectConnection(() => runMigrations(this as unknown as SyncEngine, this.options.migrations ?? []));
  }

  /** What `migrate()` and `prune()` would do now, read without writing anything (`clientdb migrate --dry-run`). */
  async migrationPlan() {
    const { planMigrations } = await import("./migrations");
    return planMigrations(this as unknown as SyncEngine, this.options.migrations ?? []);
  }

  /** Resolves when every committed write has been drained and delivered to every connection. */
  async idle(): Promise<void> {
    if (!this.running) {
      // Serverless mode: nothing runs in the background; drain inline and settle connections.
      await new Promise((resolve) => setTimeout(resolve, 0));
      await Promise.all([...this.connections].map((c) => c.settled()));
      await this.sequenceNow();
      await Promise.all([...this.connections].map((c) => c.settled()));
      return;
    }
    for (let i = 0; i < 1000; i++) {
      await new Promise((resolve) => setTimeout(resolve, 0));
      await Promise.all([...this.connections].map((c) => c.settled()));
      while (this.passRunning) await this.passRunning;
      const pending = await this.pool.query(`SELECT EXISTS (SELECT 1 FROM clientdb.changes) AS queued, (SELECT head FROM clientdb.head WHERE id = 1) AS head`);
      if (pending.rows[0].queued || Number(pending.rows[0].head) > this.lastPublished) {
        if (this.leader || pending.rows[0].queued) await this.sequenceNow();
        else await this.followAll();
        continue;
      }
      await Promise.all([...this.connections].map((c) => c.settled()));
      if (!this.passRunning) return;
    }
  }
}

/**
 * What a constraint violation means for the client, without the table and constraint names Postgres puts in its
 * message; null for any other error.
 */
function databaseRefusal(error: unknown): { code: RejectionCode; message: string } | null {
  const code = (error as { code?: unknown }).code;
  if (typeof code !== "string") return null;
  if (code === "23505") return { code: "Conflict", message: "another row already holds a value that must be unique" };
  if (code === "23503") return { code: "Conflict", message: "the row references a row that doesn't exist, or is referenced by one" };
  if (code.startsWith("23")) return { code: "Validation", message: "a value breaks a database constraint" };
  if (code.startsWith("22")) return { code: "Validation", message: "a value doesn't fit its database column" };
  return null;
}

/** The session system writes run as: no viewer, nothing checked. */
function systemSession(tenant: string): Session {
  return { viewer: null, tenant, claims: {}, readOnly: false, load: "schema", forceSync: false };
}

const DEV_ENGINES = Symbol.for("clientdb.devEngines");

function engineSchema<S extends AnySchema>(options: EngineOptions<S, any>): S {
  if (options.schema && options.schema !== options.permissions.schema) {
    throw new Error("createEngine: `schema` isn't the schema the permissions were made from (definePermissions(schema, …)); pass only `permissions`");
  }
  return options.permissions.schema;
}

/**
 * The sync engine. In development (`NODE_ENV=development`), an engine built from a URL (or `DATABASE_URL`) is kept on `globalThis`
 * so hot reloads of the route module reuse it instead of opening a new pool each time; when the schema, any
 * rule (read, write, field, `enforce`, `validate`, groups), the migrations or engine settings change,
 * the old engine is closed and replaced.
 */
const warnedPlans = new Set<string>();

/** Required relations the rules don't prove readable wherever their row is (see `unprovenRelations`), once per plan. */
function warnUnprovenRelations(schema: AnySchema, compiled: CompiledAccess) {
  if (warnedPlans.has(compiled.plan.hash)) return;
  warnedPlans.add(compiled.plan.hash);
  const unproven = unprovenRelations(schema, compiled, (model, relation) => schema.meta[model]!.forward[relation]!.mayBeUnreadable === true);
  if (!unproven.length) return;
  console.warn(
    `clientdb: the read rules don't prove these required relations readable wherever their row is, so a client may read them as null: ${unproven.join(", ")}. ` +
      "Add $.canRead(row.<relation>) to the row's rule, give the target a rule that covers the row's readers, or mark the relation .mayBeUnreadable() " +
      "(fromPrisma: models.<Model>.relations.<relation>.mayBeUnreadable) to type it nullable.",
  );
}

export function createEngine<S extends AnySchema, T = PoolClient>(options: EngineOptions<S, T>): SyncEngine<S> {
  const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env ?? {};
  // Only under a dev server (`next dev` sets NODE_ENV=development): never in production or tests.
  if (env.NODE_ENV !== "development" || isPool(options.database)) return new SyncEngine(options);
  const slot = options.database ?? env.DATABASE_URL ?? "";
  const source = (fn: unknown) => (typeof fn === "function" ? fn.toString() : null);
  const version = hashString(
    stableStringify({
      schema: engineSchema(options).hash,
      permissions: options.permissions.fingerprint,
      migrations: (options.migrations ?? []).map((m) => [m.version, m.name, m.sql, source(m.run)]),
      directUrl: options.directUrl,
      batchSize: options.batchSize,
      setup: options.setup,
      rowLevelSecurity: options.rowLevelSecurity,
      bulkRows: options.bulkRows,
      cascadeRowLimit: options.cascadeRowLimit,
      bootstrapRowWarning: options.bootstrapRowWarning,
      retention: options.retention,
      transaction: source(options.transaction),
      beforeCommit: source(options.beforeCommit),
    }),
  );
  const cache = ((globalThis as Record<symbol, unknown>)[DEV_ENGINES] ??= new Map()) as Map<string, { version: string; engine: SyncEngine<AnySchema> }>;
  const cached = cache.get(slot);
  if (cached?.version === version) return cached.engine as unknown as SyncEngine<S>;
  if (cached) void cached.engine.close().catch(() => {});
  const engine = new SyncEngine(options);
  cache.set(slot, { version, engine: engine as unknown as SyncEngine<AnySchema> });
  return engine;
}
