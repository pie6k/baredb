import { hashString, resolveDefault, stableStringify, storageOf, type AnySchema, type ModelMeta, type ModelNames } from "@clientdb/schema";
import {
  FORCE_SYNC_MAX_IDS,
  PROTOCOL_VERSION,
  InterestMatcher,
  assertFieldValue,
  loadAllowed,
  isOrderable,
  isWritableValue,
  validateCondition,
  type ForceSyncRequest,
  type ForceSyncResult,
  type Interest,
  type LoadKey,
  type LoadMode,
  type LoadResult,
  type Operation,
  type QueryRequest,
  type QueryResult,
  type RejectionCode,
  type SessionPermission,
  type SessionState,
  type SyncAction,
  type SyncPacket,
  type TransactionRejection,
  type WireTransaction,
} from "@clientdb/core";
import { RowLoader, viewerRow, viewerWireRow, type CascadeRoots, type EagerChild } from "./loader";
import { DEFAULT_TENANT, type Session } from "./auth";
import type { TableQuery } from "./pg/query";
import type { Pool, PoolClient } from "pg";
import { compileAccess, type AccessPlan } from "./permissions/compile";
import { RuleInterpreter, type RowObject } from "./permissions/interpret";
import { branchLabels, type ModelUpdateGroup, type Permissions, type Value } from "./permissions/ir";
import { Router, UNROUTED, claimGroups, isClaimGroup, isVisible, sameGroups, sameRouting, type FieldReaders, type Routing } from "./permissions/routing";
import { PgAccess } from "./pg/access";
import { ExternalTables, NativeTables, type MetaItem, type Queryable, type StoredRecord, type Tables } from "./pg/tables";
import { isPool, looksPooled, openDatabase } from "./database";
import { BatchProjection, FanoutIndex } from "./fanout";
import { RecentLog } from "./recentLog";
import pg from "pg";
import { randomBytes } from "node:crypto";
import { parseRetention, pruneLog, pruneTransactions, purgeArchived, type PruneResult, type Retention, type RetentionOptions } from "./retention";
import type { SnapshotStore } from "./snapshots";

/**
 * The server can't catch a client up from its position (`since`): it pruned the log past it (`retention.log`), or
 * its log no longer holds the position (restored from a backup). The client loads afresh, keeping its unsent changes.
 */
export class ResetRequired extends Error {
  constructor(readonly reason: string) {
    super(reason);
    this.name = "ResetRequired";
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

/**
 * Sync ids are log positions: the entry's sync id and its random nonce (`"42-k3J9xq0a"`), or `"0"` before the first
 * entry. A restored log reuses sync ids with other nonces, so a position from before the restore no longer matches.
 */
export function formatPosition(syncId: number, nonce: string): string {
  return syncId === 0 ? "0" : `${syncId}-${nonce}`;
}

/** The sync id and nonce of a position, or null when the server never issued it. */
export function parsePosition(position: unknown): { syncId: number; nonce: string } | null {
  if (position === "0") return { syncId: 0, nonce: "" };
  if (typeof position !== "string") return null;
  const match = /^([1-9][0-9]*)-([A-Za-z0-9_-]*)$/.exec(position);
  return match ? { syncId: Number(match[1]), nonce: match[2]! } : null;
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
 * malformed (`Validation`, HTTP 400: a bad query or `forceSync` request).
 */
export class RequestError extends Error {
  constructor(
    readonly code: "Forbidden" | "Validation",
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
  | ({ readonly t: "meta"; readonly protocol: number; readonly syncId: string; readonly groups: readonly string[]; readonly schemaHash: string } & SessionState)
  /** The first chunk carries the load keys the snapshot of newly granted groups delivered completely. */
  | { readonly t: "actions"; readonly actions: readonly SyncAction[]; readonly covered?: readonly LoadKey[] }
  | { readonly t: "end"; readonly syncId: string; readonly confirmed: readonly string[]; readonly rejected: readonly TransactionRejection[] }
  | { readonly t: "reset"; readonly reason: string };

export interface PushResult {
  readonly clientTransactionId: string;
  readonly status: "ok" | "duplicate" | "rejected";
  readonly rejection?: TransactionRejection;
}

export type BootstrapMessage =
  | ({ readonly t: "meta"; readonly protocol: number; readonly syncId: string; readonly groups: readonly string[]; readonly schemaHash: string } & SessionState)
  /** Rows as arrays in schema field order, followed by `_revision`, the viewer-visible groups and, for models with restricted fields, the field groups. */
  | { readonly t: "rows"; readonly model: string; readonly rows: readonly unknown[][] }
  | { readonly t: "done"; readonly model: string }
  /** Load keys the eager-relation cascade of the bootstrap delivered completely. */
  | { readonly t: "covered"; readonly covered: readonly LoadKey[] }
  | { readonly t: "end" };

export interface BootstrapOptions {
  /** Only these of the models the load mode sends (a client refetching models whose hash changed). */
  readonly models?: readonly string[];
  /**
   * `"lazy"`: no rows, only `meta` and `end` (a client that loads every model lazily). `"all"`: every model the
   * session can read. Default `"schema"`: the eager models. Refused (`NotAllowedError`) beyond the session's `load`.
   */
  readonly load?: LoadMode;
  readonly batchSize?: number;
  /** Sequence pending changes first (captured external writes included), so the snapshot is current. Default true. */
  readonly sequenceInline?: boolean;
}

/* ------------------------------------------------------------------------------------------------
 * Log format
 * ---------------------------------------------------------------------------------------------- */

export type LogAction =
  | {
      readonly kind: "row";
      readonly model: string;
      readonly id: string;
      readonly revision: number;
      readonly type: "upsert" | "delete";
      readonly data: RowObject | null;
      readonly groups: readonly string[];
      /** For models with restricted fields: which groups read which of them. */
      readonly fieldReaders?: FieldReaders;
      readonly oldGroups: readonly string[];
    }
  | { readonly kind: "groups"; readonly viewerId: string; readonly add: readonly string[]; readonly remove: readonly string[] }
  /** Bulk change: every connection of the tenant re-fetches the model. Carries no row data. */
  | { readonly kind: "invalidate"; readonly model: string; readonly groups: readonly string[] };

export interface LogBatch {
  readonly syncId: number;
  readonly nonce: string;
  readonly tenantId: string;
  readonly clientId: string | null;
  readonly clientTransactionId: string | null;
  readonly actions: readonly LogAction[];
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
 * A session lost groups: rows it could read only through them leave its devices. `"claim"`: the session callback
 * no longer grants a claim; `"rules"`: a write changed what the viewer's rules give them.
 */
export interface AccessRemovedEvent {
  readonly session: Session;
  readonly groups: readonly string[];
  readonly reason: "claim" | "rules";
}

/** Observability hooks (`createEngine({ hooks })`). They receive who did what and the outcome, never row data. */
export interface EngineHooks {
  readonly onWriteRejected?: (event: WriteRejectedEvent) => void | Promise<void>;
  readonly onAccessRemoved?: (event: AccessRemovedEvent) => void | Promise<void>;
}

export interface EngineOptions<S extends AnySchema = AnySchema> {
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
  readonly batchSize?: number;
  /**
   * Where model rows live. Default: the tables the schema maps to (`fromPrisma` maps onto Prisma's tables),
   * otherwise engine-owned tables. Pass `new NativeTables(schema)` to force engine-owned tables.
   */
  readonly tables?: Tables;
  /** Optional bootstrap cache shared by all members of a group. */
  readonly snapshotStore?: SnapshotStore;
  /**
   * Defense in depth: Postgres row-level security on model tables so a query can only touch the tenant
   * set for its transaction (`clientdb.tenant`). Run the engine as a non-superuser role (superusers bypass RLS).
   */
  readonly rowLevelSecurity?: boolean;
  /** @internal Benchmarks: `false` re-routes rows whose read rule is `$.canRead(row.parent)` per row instead of set-based (default true). */
  readonly bulkInherit?: boolean;
  /** Bulk changes above this many rows (per tenant and model) emit one invalidation instead of per-row actions. */
  readonly resyncInvalidateThreshold?: number;
  /** Migrations applied by `migrate()`. */
  readonly migrations?: readonly import("./migrations").Migration[];
  /**
   * At most this many rows per load come through `eager: true` relations (default 5,000). Load keys a cut
   * cascade didn't deliver completely stay partial on the client, which loads them when they are read.
   */
  readonly cascadeRowLimit?: number;
  /**
   * Warn (once per viewer) when one bootstrap sends more rows than this (default 20,000); `false` turns
   * the warning off.
   */
  readonly bootstrapRowWarning?: number | false;
  /** Called on refused writes and removed access, with no row data (safe to log). */
  readonly hooks?: EngineHooks;
  /**
   * How long the sync log and archived rows are kept, e.g. `{ log: "30d", archived: "90d" }` (default: forever).
   * `engine.prune()` applies it; `start()` runs it hourly and `clientdb migrate` on every deploy.
   */
  readonly retention?: RetentionOptions;
  /**
   * How many of the newest published log actions to keep in memory (default 50,000), so catch-ups of recent
   * positions (polls, reconnects) don't read the log table. Memory is about twice that many actions' rows. 0 turns
   * it off.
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

const RETRYABLE = new Set(["40P01", "40001"]);
/** Captured writes turned into outbox rows per transaction. */
const CHANGES_BATCH = 500;
/** Drain-and-sequence steps one `sequenceNow` run takes at most. */
const SEQUENCE_STEPS = 20;
/** How often the background loop of `start()` prunes (see `retention`). */
const PRUNE_INTERVAL = 3_600_000;

/* ------------------------------------------------------------------------------------------------
 * Write transaction
 * ---------------------------------------------------------------------------------------------- */

interface Written {
  readonly model: string;
  readonly id: string;
  before: RowObject | null;
  beforeGroups: string[];
  after: RowObject | null;
}

class TxWriter {
  private readonly written = new Map<string, Written>();
  /** `recheck`: rows routed again without a data change; `resend` ones are sent again whatever their routing. */
  private readonly rechecked = new Map<string, { readonly model: string; readonly id: string; readonly row: RowObject; readonly resend: boolean }>();
  /** `model:id` of rows whose data or routing was out of date (what `forceSync` reports as repaired). */
  readonly repaired = new Set<string>();
  private readonly interpreter: RuleInterpreter;
  private readonly router: Router;
  private readonly viewer: { readonly id: string | null; readonly claims: ReadonlySet<string> };
  /** The operation being applied (what a rejection names). */
  at: { readonly model: string | null; readonly operation: Operation["type"] } | null = null;

  constructor(
    private readonly engine: SyncEngine,
    private readonly db: PgAccess,
    session: Session,
    private readonly system: boolean,
  ) {
    this.interpreter = new RuleInterpreter(engine.permissions, db);
    this.router = new Router(engine.permissions, engine.plan, db);
    this.viewer = { id: session.viewer, claims: new Set(session.claims) };
  }

  private get viewerId() {
    return this.viewer.id;
  }

  private get schema() {
    return this.engine.schema;
  }

  private record(model: string, id: string, before: RowObject | null, beforeGroups: string[], after: RowObject | null) {
    const key = `${model}:${id}`;
    const existing = this.written.get(key);
    if (existing) existing.after = after;
    else this.written.set(key, { model, id, before, beforeGroups, after });
  }

  /**
   * The stored row an operation names, for update, archive, unarchive and delete. A row the viewer can't read is
   * refused exactly like a missing one, before any rule or field check could tell them apart. Rows this
   * transaction wrote count as readable: the viewer knows they exist.
   */
  private async existing(model: string, id: string): Promise<StoredRecord> {
    const stored = await this.db.getStored(model, id, true);
    const readable = stored && (this.system || this.written.has(`${model}:${id}`) || (await this.interpreter.canRead(model, stored.row, this.viewer)));
    if (!readable) throw new Rejection("NotFound", `${model} ${id} not found`);
    return stored;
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
    if (error) throw new Rejection("Validation", error);
  }

  /** `enforce` only checks: each listed field must already hold the enforced value. */
  private checkEnforced(model: string, row: RowObject, fields: Iterable<string>) {
    if (this.system) return;
    const enforced = this.engine.permissions.enforced(model);
    for (const field of fields) {
      const value = enforced[field];
      if (!value) continue;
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
    if (await this.db.getStored(model, row.id as string, false)) throw new Rejection("Conflict", `${model} ${row.id} already exists`);
    const [revision] = await this.db.nextRevisions(1);
    const stored = await this.db.insert(model, row, revision!, UNROUTED);
    this.record(model, row.id as string, null, [], stored);
  }

  private async update(model: string, id: string, data: RowObject, kind: "update" | "archive" | "unarchive") {
    const meta = this.assertModel(model);
    const stored = await this.existing(model, id);
    const before = stored.row;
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
    const [revision] = await this.db.nextRevisions(1);
    this.record(model, id, before, stored.groups, await this.db.update(model, id, patch, revision!));
  }

  private async delete(model: string, id: string) {
    this.assertModel(model);
    const stored = await this.existing(model, id);
    await this.allow(model, "delete", stored.row);
    await this.validate(model, "delete", stored.row, null);
    const order: { model: string; row: RowObject; groups: string[] }[] = [];
    const visited = new Set<string>();
    const visit = async (m: string, row: RowObject, groups: string[]) => {
      visited.add(`${m}:${row.id}`);
      for (const childMeta of Object.values(this.schema.meta)) {
        for (const relation of Object.values(childMeta.forward)) {
          if (relation.target !== m) continue;
          for (const child of await this.db.find(childMeta.name, relation.fk, row.id)) {
            if (visited.has(`${childMeta.name}:${child.id}`)) continue;
            if (relation.onDelete === "cascade") {
              const childStored = await this.db.getStored(childMeta.name, child.id as string, true);
              if (childStored) await visit(childMeta.name, childStored.row, childStored.groups);
            } else if (relation.onDelete === "setNull") {
              // Nulling a reference is a consequence of the delete, not a separate user edit.
              const childStored = await this.db.getStored(childMeta.name, child.id as string, true);
              if (!childStored || childStored.row[relation.fk] === null) continue;
              const [revision] = await this.db.nextRevisions(1);
              this.record(childMeta.name, child.id as string, childStored.row, childStored.groups, await this.db.update(childMeta.name, child.id as string, { [relation.fk]: null }, revision!));
            } else {
              throw new Rejection("Conflict", `Cannot delete ${m} ${row.id}: referenced by ${childMeta.name}.${relation.fk}`);
            }
          }
        }
      }
      order.push({ model: m, row, groups });
    };
    await visit(model, stored.row, stored.groups);
    for (const entry of order) {
      await this.db.delete(entry.model, entry.row.id as string);
      this.record(entry.model, entry.row.id as string, entry.row, entry.groups, null);
    }
  }

  /**
   * Records writes made outside the engine (e.g. by Prisma Client in the same transaction): "before" is the
   * last synced snapshot, "after" the row as it is now, read with one statement per model. Rows removed by
   * `ON DELETE CASCADE` or nulled by `ON DELETE SET NULL` are found through the snapshots of referencing rows.
   */
  async recordExternal(changes: readonly { readonly model: string; readonly id: string }[], seen = new Set<string>()) {
    const byModel = new Map<string, string[]>();
    for (const { model, id } of changes) {
      const key = `${model}:${id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const ids = byModel.get(model);
      if (ids) ids.push(id);
      else byModel.set(model, [id]);
    }
    const deleted = new Map<string, string[]>();
    for (const [model, ids] of byModel) {
      const befores = await this.db.tables.snapshots(this.db.client, this.db.tenantId, model, ids);
      const currents = await this.db.getStoredMany(model, ids, true);
      for (const id of ids) {
        const before = befores.get(id);
        const current = currents.get(id);
        if (!before && !current) continue;
        // Already recorded (e.g. by changed() in the writing transaction, then again from the trigger queue).
        if (before && current && stableStringify(before.row) === stableStringify(current.row)) continue;
        this.record(model, id, before?.row ?? null, before?.groups ?? [], current?.row ?? null);
        if (this.db.tables.kind === "external") this.repaired.add(`${model}:${id}`);
        if (current || !before) continue;
        const ids = deleted.get(model);
        if (ids) ids.push(id);
        else deleted.set(model, [id]);
      }
    }
    if (deleted.size === 0) return;
    const referencing: { model: string; id: string }[] = [];
    for (const childMeta of Object.values(this.schema.meta)) {
      for (const relation of Object.values(childMeta.forward)) {
        const ids = deleted.get(relation.target);
        if (!ids) continue;
        const refs = await this.db.client.query(`SELECT id FROM clientdb_row WHERE tenant_id = $1 AND model = $2 AND data->>$3 = ANY($4::text[])`, [this.db.tenantId, childMeta.name, relation.fk, ids]);
        for (const ref of refs.rows) referencing.push({ model: childMeta.name, id: ref.id as string });
      }
    }
    if (referencing.length) await this.recordExternal(referencing, seen);
  }

  /**
   * `forceSync`: records the rows whose table row differs from their synced copy, as the capture triggers would, and
   * routes every other one again, recomputing the memberships it defines. Engine-owned tables keep no synced copy:
   * their rows are all sent again.
   */
  async recheck(rows: readonly { readonly model: string; readonly id: string }[]) {
    const resend = this.db.tables.kind !== "external";
    if (!resend) await this.recordExternal(rows);
    const byModel = new Map<string, string[]>();
    for (const { model, id } of rows) {
      if (this.written.has(`${model}:${id}`)) continue;
      const ids = byModel.get(model);
      if (ids) ids.push(id);
      else byModel.set(model, [id]);
    }
    for (const [model, ids] of byModel) {
      for (const [id, record] of await this.db.getStoredMany(model, ids, true)) this.rechecked.set(`${model}:${id}`, { model, id, row: record.row, resend });
    }
  }

  /** Set-based re-tagging of pure-inherit children (and their children) of rows whose groups changed. */
  private async cascadeInherit(
    model: string,
    parentIds: readonly string[],
    groups: readonly string[],
    inherit: Readonly<Record<string, { parent: string; fk: string }>>,
    actions: LogAction[],
    emitted: Set<string>,
  ) {
    for (const [childModel, link] of Object.entries(inherit)) {
      if (link.parent !== model) continue;
      const changed = await this.db.tables.cascadeGroups(this.db.client, this.db.tenantId, childModel, link.fk, parentIds, groups);
      if (changed.length === 0) continue;
      for (const record of changed) {
        const id = String(record.row.id);
        emitted.add(`${childModel}:${id}`);
        this.repaired.add(`${childModel}:${id}`);
        actions.push(upsertAction(childModel, id, record.revision, record.row, record, record.oldGroups));
      }
      await this.cascadeInherit(childModel, changed.map((r) => String(r.row.id)), groups, inherit, actions, emitted);
    }
  }

  /**
   * Routes the target rows and stores the routings that changed (and of every written row), with one read, one
   * revision allocation and one metadata write per model, then re-tags the children of rows whose groups changed.
   */
  private async reroute(
    targets: readonly (readonly [string, ReadonlySet<string>])[],
    inherit: Readonly<Record<string, { parent: string; fk: string }>>,
    actions: LogAction[],
    emitted: Set<string>,
  ) {
    const changed: { model: string; id: string; stored: StoredRecord; routing: Routing }[] = [];
    for (const [model, ids] of targets) {
      const stored = await this.db.getStoredMany(model, [...ids].filter((id) => !emitted.has(`${model}:${id}`)), false);
      if (!this.engine.syncs(model)) {
        // Rows clients never receive (serverOnly models, rules read them) keep their last value as the "before"
        // state of the next external write, so a changed or deleted membership still re-routes.
        for (const [id, record] of stored) if (this.written.has(`${model}:${id}`)) changed.push({ model, id, stored: record, routing: UNROUTED });
        continue;
      }
      const parent = inherit[model];
      if (!parent) await this.router.prefetch(model, [...stored.values()].map((record) => record.row));
      const parents = parent ? await this.db.getStoredMany(parent.parent, [...new Set([...stored.values()].map((record) => record.row[parent.fk]).filter((id) => id != null).map(String))], false) : null;
      for (const [id, record] of stored) {
        const parentId = parent ? record.row[parent.fk] : null;
        const routing: Routing = parent ? { groups: parentId == null ? [] : (parents!.get(String(parentId))?.groups ?? []), fieldReaders: {} } : await this.router.route(model, record.row);
        const key = `${model}:${id}`;
        const same = sameRouting(routing, record);
        if (same && !this.written.has(key) && !this.rechecked.get(key)?.resend) continue;
        if (!same) this.repaired.add(key);
        changed.push({ model, id, stored: record, routing });
      }
    }
    if (changed.length === 0) return;
    const revisions = await this.db.nextRevisions(changed.length);
    const byModel = new Map<string, MetaItem[]>();
    changed.forEach((entry, index) => {
      const items = byModel.get(entry.model) ?? [];
      items.push({ id: entry.id, row: entry.stored.row, revision: revisions[index]!, ...entry.routing });
      byModel.set(entry.model, items);
      emitted.add(`${entry.model}:${entry.id}`);
      if (this.engine.syncs(entry.model)) actions.push(upsertAction(entry.model, entry.id, revisions[index]!, entry.stored.row, entry.routing, entry.stored.groups));
    });
    for (const [model, items] of byModel) await this.db.tables.setMetaMany(this.db.client, this.db.tenantId, model, items);
    // Children of parents that moved to the same groups are re-tagged together.
    const moved = new Map<string, { model: string; groups: readonly string[]; ids: string[] }>();
    for (const entry of changed) {
      if (!this.engine.syncs(entry.model) || sameGroups(entry.routing.groups, entry.stored.groups)) continue;
      const key = `${entry.model}\u0000${entry.routing.groups.join("\u0000")}`;
      const group = moved.get(key) ?? { model: entry.model, groups: entry.routing.groups, ids: [] };
      group.ids.push(entry.id);
      moved.set(key, group);
    }
    for (const group of moved.values()) await this.cascadeInherit(group.model, group.ids, group.groups, inherit, actions, emitted);
  }

  /** Re-routes affected rows, computes membership deltas and returns the log actions. */
  async finish(): Promise<LogAction[]> {
    await this.engine.assertServingPlan(this.db.client, { forWrite: true });
    const plan = this.engine.plan;
    const targets = new Map<string, Set<string>>();
    const addTarget = (model: string, id: string) => {
      let set = targets.get(model);
      if (!set) targets.set(model, (set = new Set()));
      set.add(id);
    };
    const viewers = new Set<string>();
    const bulk = this.engine.options.bulkInherit !== false;
    const inherit = bulk ? plan.inherit : {};

    for (const entry of this.written.values()) {
      const changed =
        entry.before && entry.after ? new Set(Object.keys(entry.after).filter((f) => !Object.is(entry.before![f], entry.after![f]))) : null;
      if (entry.after) addTarget(entry.model, entry.id);
      for (const watch of plan.watches) {
        if (watch.model !== entry.model || watch.reverse.length === 0 || inherit[watch.target]) continue;
        if (changed && ![...watch.fields].some((f) => changed.has(f))) continue;
        for (const row of [entry.before, entry.after]) {
          if (!row) continue;
          for (const id of await this.router.affected(watch, row)) addTarget(watch.target, id);
        }
      }
      for (const viewer of this.router.affectedViewers(entry.model, entry.before, entry.after, changed)) {
        if (viewer !== "*") viewers.add(viewer);
        else for (const id of await this.db.tables.ids(this.db.client, this.db.tenantId, this.engine.permissions.viewerModel)) viewers.add(id);
      }
    }
    for (const entry of this.rechecked.values()) {
      addTarget(entry.model, entry.id);
      // A membership row recomputes its viewers; one that names every viewer (`"*"`) is left to its next write.
      for (const viewer of this.router.affectedViewers(entry.model, entry.row, entry.row, null)) if (viewer !== "*") viewers.add(viewer);
    }

    const actions: LogAction[] = [];
    for (const entry of this.written.values()) {
      if (entry.after) continue;
      await this.db.tables.forget(this.db.client, this.db.tenantId, entry.model, entry.id);
      if (!this.engine.syncs(entry.model)) continue;
      const [revision] = await this.db.nextRevisions(1);
      actions.push({ kind: "row", model: entry.model, id: entry.id, revision: revision!, type: "delete", data: null, groups: [], oldGroups: entry.beforeGroups });
    }
    const emitted = new Set<string>();
    // Rows routed by their own rules first; pure-inherit rows then read their (already updated) parent.
    await this.reroute([...targets].filter(([model]) => !inherit[model]), inherit, actions, emitted);
    await this.reroute([...targets].filter(([model]) => inherit[model]), inherit, actions, emitted);
    for (const viewerId of [...viewers].sort()) {
      const lock = await this.db.client.query(`SELECT groups FROM clientdb_viewer_groups WHERE tenant_id = $1 AND viewer_id = $2 FOR UPDATE`, [this.db.tenantId, viewerId]);
      const old = new Set<string>((lock.rows[0]?.groups as string[] | undefined) ?? []);
      const next = new Set(await this.router.viewerGroups(viewerId));
      const add = [...next].filter((g) => !old.has(g));
      const remove = [...old].filter((g) => !next.has(g));
      if (!add.length && !remove.length) continue;
      await this.db.client.query(
        `INSERT INTO clientdb_viewer_groups (tenant_id, viewer_id, groups) VALUES ($1, $2, $3) ON CONFLICT (tenant_id, viewer_id) DO UPDATE SET groups = EXCLUDED.groups`,
        [this.db.tenantId, viewerId, [...next].sort()],
      );
      actions.push({ kind: "groups", viewerId, add, remove });
    }
    return actions;
  }
}

/** The model an operation writes (a restore's first row's). */
function operationModel(op: Operation): string | null {
  if (op.type === "restore") return op.rows[0]?.model ?? null;
  return op.model;
}

/* ------------------------------------------------------------------------------------------------
 * Connections and fanout
 * ---------------------------------------------------------------------------------------------- */

export interface ConnectOptions {
  readonly session: Session;
  readonly clientId: string;
  readonly send: (packet: SyncPacket) => void;
  /** Resume from this sync id with these groups (reconnect); omit for a full bootstrap. */
  readonly since?: string | null;
  readonly knownGroups?: readonly string[];
  /**
   * The client's load mode (default `"schema"`), refused (`NotAllowedError`) beyond the session's `load`. `"lazy"`:
   * without `since`, start from the current head with no rows, and newly granted groups bring none. `"all"`: they
   * bring the rows of every model.
   */
  readonly load?: LoadMode;
  /** Further client ids whose transactions this connection relays (multi-tab leader). */
  readonly clientIds?: readonly string[];
  /** The rows of lazy models the client keeps (`Hello.interest`): other row changes of those models aren't sent. */
  readonly interest?: Interest;
  /**
   * The engine dropped the connection: a delivery or a write failed on a database error, so what it should have
   * sent is lost. Close the transport; the client reconnects, resumes from the last sync id it received and resends
   * its unconfirmed transactions.
   */
  readonly abort?: (error: unknown) => void;
}

export class Connection {
  /** The groups the client holds, as of the last delivered packet. */
  readonly groups = new Set<string>();
  readonly clientIds: Set<string>;
  cursor = 0;
  private queue: Promise<void> = Promise.resolve();
  /** Deliveries queued and not finished. */
  private pending = 0;
  /** Groups published group changes give the connection, by how many of them are not delivered yet. */
  private readonly expected = new Map<string, number>();
  /** The groups the fanout index lists the connection under (see `FanoutIndex`). */
  readonly indexed = new Set<string>();
  closed = false;
  /** The verified session; its claims and read-only flag change through `engine.updateSession`. */
  session: Session;
  readonly load: LoadMode;
  /** Which row actions the client keeps (`setInterest`); null: every one it may read. */
  interest: InterestMatcher | null = null;

  constructor(
    private readonly engine: SyncEngine,
    readonly options: ConnectOptions,
  ) {
    this.clientIds = new Set([options.clientId, ...(options.clientIds ?? [])]);
    this.session = options.session;
    this.load = options.load ?? "schema";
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

  /** Sets the groups of a connection that just loaded its state. */
  setGroups(groups: readonly string[]) {
    for (const group of groups) {
      this.groups.add(group);
      this.engine.fanout.route(this, group);
    }
    this.engine.fanout.routed(this);
  }

  /** A published group change will give the connection these groups: batches after it must reach the connection. */
  expectGroups(add: readonly string[]) {
    for (const group of add) {
      this.expected.set(group, (this.expected.get(group) ?? 0) + 1);
      this.engine.fanout.route(this, group);
    }
  }

  /** Applies a group change; `expected` when `expectGroups` announced it. Returns the groups that actually changed. */
  applyGroups(add: readonly string[], remove: readonly string[], expected: boolean) {
    const added: string[] = [];
    const removed: string[] = [];
    for (const group of remove) if (this.groups.delete(group)) removed.push(group);
    for (const group of add) {
      if (!this.groups.has(group)) added.push(group);
      this.groups.add(group);
      this.engine.fanout.route(this, group);
    }
    if (expected) this.unexpect(add);
    for (const group of remove) this.release(group);
    return { added, removed };
  }

  /** Forgets announced groups whose change won't be applied (the connection's state already includes it). */
  unexpect(add: readonly string[]) {
    for (const group of add) {
      const count = (this.expected.get(group) ?? 1) - 1;
      if (count > 0) this.expected.set(group, count);
      else this.expected.delete(group);
      this.release(group);
    }
  }

  private release(group: string) {
    if (!this.groups.has(group) && !this.expected.has(group)) this.engine.fanout.unroute(this, group);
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
    return Promise.all([this.queue, this.mutations]).then(() => {});
  }

  /**
   * Replaces the client's interest (the WebSocket `interest` message), in order with deliveries: the batches after it
   * follow the new interest. Changes since `interest.from` (rows the client loaded at that position) up to what the
   * connection already received are sent first. Throws `InterestError` for a malformed interest.
   */
  setInterest(interest: Interest): Promise<void> {
    const matcher = new InterestMatcher(this.engine.schema, interest);
    return this.enqueue(() => this.engine.applyInterest(this, matcher));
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
        const result = await this.engine.mutate({ session: this.session, clientId }, tx);
        if (!result.ok) this.send({ syncId: null, actions: [], rejected: [result.rejection] });
        // Already applied earlier (resend after reconnect): its confirmation may have been missed.
        else if (result.duplicate) this.send({ syncId: null, actions: [], confirmed: [tx.clientTransactionId] });
      }
    }).catch((error) => this.drop(error));
    return this.mutations;
  }

  /**
   * A barrier (the socket's `sync`): resolves once the transactions this connection received so far are applied
   * and everything committed before the call is delivered to it.
   */
  async barrier(): Promise<void> {
    await this.mutations;
    await this.engine.sequenceNow();
    await this.enqueue(async () => {});
  }

  close() {
    this.closed = true;
    this.engine.disconnect(this);
  }
}

/* ------------------------------------------------------------------------------------------------
 * Engine
 * ---------------------------------------------------------------------------------------------- */

/** Ids per model key, e.g. `{ project: [projectId], member: memberIds }`. */
export type ChangedRows<S extends AnySchema> = { readonly [N in ModelNames<S>]?: readonly string[] };

export class SyncEngine<S extends AnySchema = AnySchema> {
  readonly plan: AccessPlan;
  readonly schema: S;
  readonly permissions: Permissions<S>;
  readonly tables: Tables;
  private readonly connections = new Set<Connection>();
  readonly fanout = new FanoutIndex();
  private readonly recentLog: RecentLog;
  /** Names this engine in its notifications, so it isn't woken by its own. */
  private readonly instance = randomBytes(6).toString("base64url");
  /** Ends an outbox insert: wakes the sequencing engine, in whichever process, when the transaction commits. */
  private readonly wakeSequencer = `RETURNING pg_notify('clientdb_sequence', '${this.instance}')::text AS woken`;
  private sequencing: Promise<void> | null = null;
  private sequencingNext: Promise<void> | null = null;
  private leaseClient: PoolClient | null = null;
  private leader = false;
  private running = false;
  private passRunning: Promise<unknown> | null = null;
  private wakeRequested = false;
  private timer: ReturnType<typeof setInterval> | null = null;
  private fanoutQueue: Promise<void> = Promise.resolve();
  private lastPublished = 0;
  /** `eager: true` relations by parent model. */
  private readonly eagerChildren = new Map<string, EagerChild[]>();
  /** Viewers (`tenant\0viewer`) already warned about a large bootstrap. */
  private readonly warnedBootstraps = new Set<string>();
  /** `options.retention` in milliseconds; null keeps forever. */
  readonly retention: Retention;
  private lastPrune = 0;
  private pruning: Promise<unknown> | null = null;

  constructor(readonly options: EngineOptions<S>) {
    this.schema = engineSchema(options);
    this.retention = parseRetention(options.retention);
    this.permissions = options.permissions;
    this.plan = compileAccess(options.permissions);
    const storage = storageOf(this.schema);
    this.tables = options.tables ?? (storage ? new ExternalTables(this.schema, storage) : new NativeTables(this.schema));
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
    return Object.hasOwn(this.plan.routes, model);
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

  async install() {
    await this.tables.install(this.pool, { rowLevelSecurity: this.options.rowLevelSecurity });
  }

  private migrationCheck: Promise<string | null> | null = null;
  private readonly reportedProblems = new Set<string>();

  /** Called by `migrate()`: the database now matches this engine's schema and access plan. */
  markMigrated() {
    this.migrationCheck = Promise.resolve(null);
  }

  private planVersion: string | null = null;

  /**
   * Refuses to go on when another process's `migrate()` switched the database to other permission rules or another
   * schema: routing rows or computing groups with this process's own would leave them wrong for good. `forWrite`
   * takes the plan lock, so a `migrate()` switching plans waits for this transaction and re-routes what it wrote.
   */
  async assertServingPlan(client: Queryable, options: { forWrite?: boolean } = {}): Promise<void> {
    this.planVersion ??= (await import("./migrations")).servingVersion(this);
    if (options.forWrite) await client.query(`SELECT 1 AS locked FROM (SELECT pg_advisory_xact_lock_shared(hashtext('clientdb_plan'))) AS plan_lock`);
    const served = (await client.query(`SELECT plan->>'version' AS version FROM clientdb_schema WHERE id = 2`)).rows[0]?.version ?? null;
    if (served === this.planVersion) return;
    this.migrationCheck = null;
    throw new Unavailable(
      served === null
        ? "engine.migrate() has never run on this database"
        : "engine.migrate() switched the database to other permission rules or another schema than this process was built with; replace it with the new release",
    );
  }

  /**
   * Null when this engine may serve clients; otherwise why not (e.g. `engine.migrate()` hasn't run for the
   * current permission rules). A passing check is cached; a failing one is re-checked on the next call, so
   * a migration run by another process (a deploy step) takes effect without a restart.
   */
  async servingProblem(): Promise<string | null> {
    this.migrationCheck ??= import("./migrations").then(({ migrationProblem }) => migrationProblem(this));
    const check = this.migrationCheck;
    const problem = await check.catch((error: Error) => `cannot read the migration state: ${error.message}`);
    if (problem === null) return null;
    if (this.migrationCheck === check) this.migrationCheck = null;
    const message = `clientdb: refusing to serve clients: ${problem}. Run \`await engine.migrate()\` (e.g. in your deploy step) and retry.`;
    if (!this.reportedProblems.has(message)) {
      this.reportedProblems.add(message);
      console.error(message);
    }
    return message;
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

  /** Starts the sequencer (if this instance wins the lease) or follows the log otherwise. */
  async start() {
    if (this.running) return;
    this.running = true;
    await this.servingProblem();
    this.leaseClient = await this.pool.connect();
    const lease = await this.leaseClient.query(`SELECT pg_try_advisory_lock(hashtext('clientdb_sequencer')) AS ok`);
    this.leader = lease.rows[0].ok === true;
    // Outbox inserts and captured writes notify the sequencer on commit, sequencing passes the followers; the
    // timer stays as the fallback for notifications lost with a dropped connection.
    this.leaseClient.on("notification", this.notified);
    await this.leaseClient.query(this.leader ? "LISTEN clientdb_sequence; LISTEN clientdb_log" : "LISTEN clientdb_log");
    const head = await this.pool.query(`SELECT head FROM clientdb_head WHERE id = 1`);
    this.lastPublished = Number(head.rows[0].head);
    this.timer = setInterval(() => this.wake(), 250);
  }

  private readonly notified = (message: pg.Notification) => {
    if (message.payload !== this.instance) this.wake();
  };

  async stop() {
    this.running = false;
    if (this.timer) clearInterval(this.timer);
    await this.passRunning;
    await this.pruning;
    await this.fanoutQueue;
    if (this.leaseClient) {
      this.leaseClient.off("notification", this.notified);
      await this.leaseClient.query("UNLISTEN *");
      if (this.leader) await this.leaseClient.query(`SELECT pg_advisory_unlock(hashtext('clientdb_sequencer'))`);
      this.leaseClient.release();
    }
    this.leaseClient = null;
  }

  /** Wakeup hint after commits (out-of-band; a lost hint only adds poll latency). */
  wake() {
    if (!this.running) return;
    if (this.leader && !this.pruning && Date.now() - this.lastPrune >= PRUNE_INTERVAL && (this.retention.log !== null || this.retention.transactions !== null || this.retention.archived !== null)) {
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
    // Publishing always tails the log, so batches sequenced by other processes (inline/serverless) reach
    // this process's WebSocket connections too.
    this.passRunning = (this.leader ? this.sequenceNow() : this.followPass())
      // The timer wakes it again: a failed pass (a deadlock, a dropped connection) is retried, not fatal.
      .catch((error: Error) => console.warn("clientdb: background pass failed", error.message))
      .finally(() => {
        this.passRunning = null;
        if (this.wakeRequested) {
          this.wakeRequested = false;
          this.wake();
        }
      });
  }

  /**
   * Sequences what was committed before the call (inline mode: after a push, before a pull), up to
   * `SEQUENCE_STEPS` batches; a longer backlog continues in the background loop. Calls while a run is in progress
   * share the one run that starts after it.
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
    for (let step = 0; step < SEQUENCE_STEPS; step++) {
      const more = await this.sequenceStep();
      if (this.connections.size) await this.followAll();
      if (!more) return;
    }
    // A backlog: the background loop continues with it, and callers aren't held up for longer.
    this.wake();
  }

  /**
   * One sequencing step: turns a batch of captured writes into log actions and moves committed outbox rows into
   * the log, with monotonic sync ids, in one transaction. Safe to run from any number of processes at once: steps
   * are serialized by a transaction-scoped advisory lock, so ids follow commit order and group changes keep their
   * order. True when it took a full batch of either (more wait); otherwise it took everything committed before it.
   */
  private async sequenceStep(changesBatch = CHANGES_BATCH): Promise<boolean> {
    const client = await this.pool.connect();
    const outboxBatch = this.options.batchSize ?? 500;
    let batches: LogBatch[] = [];
    let more = false;
    try {
      await client.query("BEGIN");
      await client.query(`SELECT pg_advisory_xact_lock(hashtext('clientdb_sequence_pass'))`);
      const captured = await this.captureBatch(client, changesBatch);
      const taken = await client.query(
        `DELETE FROM clientdb_outbox WHERE id IN (SELECT id FROM clientdb_outbox ORDER BY id LIMIT $1 FOR UPDATE SKIP LOCKED) RETURNING id, tenant_id, client_id, client_transaction_id, actions`,
        [outboxBatch],
      );
      more = captured.taken === changesBatch || taken.rows.length === outboxBatch;
      const entries: Omit<LogBatch, "syncId" | "nonce">[] = taken.rows
        .sort((a, b) => Number(a.id) - Number(b.id))
        .map((row) => ({ tenantId: row.tenant_id, clientId: row.client_id, clientTransactionId: row.client_transaction_id, actions: row.actions }));
      // Last: its group changes were computed on top of those of the outbox rows committed before it.
      if (captured.actions.length) entries.push({ tenantId: DEFAULT_TENANT, clientId: null, clientTransactionId: null, actions: captured.actions });
      if (entries.length === 0) {
        await client.query("COMMIT");
        return more;
      }
      // Wakes the engines that publish the log to their connections, on commit.
      const head = await client.query(`UPDATE clientdb_head SET head = head + $1 WHERE id = 1 RETURNING head, pg_notify('clientdb_log', $2)::text AS notified`, [entries.length, this.instance]);
      const start = Number(head.rows[0].head) - entries.length + 1;
      // The head went back: the database was restored from a backup, and the batches kept in memory are gone.
      if (start <= this.lastPublished) this.recentLog.clear();
      batches = entries.map((entry, i) => ({ ...entry, syncId: start + i, nonce: randomBytes(6).toString("base64url") }));
      const values: unknown[] = [];
      const placeholders = batches.map((b, i) => {
        values.push(b.syncId, b.nonce, b.tenantId, b.clientId, b.clientTransactionId, JSON.stringify(b.actions));
        return `($${i * 6 + 1}, $${i * 6 + 2}, $${i * 6 + 3}, $${i * 6 + 4}, $${i * 6 + 5}, $${i * 6 + 6})`;
      });
      await client.query(`INSERT INTO clientdb_log (sync_id, nonce, tenant_id, client_id, client_transaction_id, actions) VALUES ${placeholders.join(", ")}`, values);
      // Record, per group, the last sync id that changed its contents (snapshot-cache validity).
      const touched = new Map<string, { tenant: string; group: string; syncId: number }>();
      for (const batch of batches) {
        for (const action of batch.actions) {
          if (action.kind === "groups") continue;
          const groups = action.kind === "row" ? [...action.groups, ...action.oldGroups] : action.groups;
          for (const group of groups) touched.set(`${batch.tenantId}\u0000${group}`, { tenant: batch.tenantId, group, syncId: batch.syncId });
        }
      }
      if (touched.size) {
        const entries = [...touched.values()];
        await client.query(
          `INSERT INTO clientdb_group_touch (tenant_id, group_key, last_sync_id) SELECT * FROM unnest($1::text[], $2::text[], $3::bigint[]) ON CONFLICT (tenant_id, group_key) DO UPDATE SET last_sync_id = GREATEST(clientdb_group_touch.last_sync_id, EXCLUDED.last_sync_id)`,
          [entries.map((e) => e.tenant), entries.map((e) => e.group), entries.map((e) => e.syncId)],
        );
      }
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    } finally {
      client.release();
    }
    // Batches sequenced by other processes come between: those follow the log in order.
    if (batches.length && batches[0]!.syncId === this.lastPublished + 1) this.publish(batches);
    return more;
  }

  /** Takes a batch of the writes the capture triggers recorded (`clientdb_changes`) and returns their log actions. */
  private async captureBatch(client: PoolClient, batchSize: number): Promise<{ taken: number; actions: LogAction[] }> {
    if (this.tables.kind !== "external") return { taken: 0, actions: [] };
    await client.query(`SELECT set_config('clientdb.tenant', $1, true)`, [DEFAULT_TENANT]);
    const taken = await client.query(`DELETE FROM clientdb_changes WHERE id IN (SELECT id FROM clientdb_changes ORDER BY id LIMIT $1) RETURNING model, row_id`, [batchSize]);
    const changes = taken.rows.filter((change) => this.schema.meta[change.model]).map((change) => ({ model: change.model as string, id: change.row_id as string }));
    return { taken: taken.rows.length, actions: changes.length ? await this.changeActions(client, DEFAULT_TENANT, changes) : [] };
  }

  /** Publishes every log batch after the last published one to this process's connections. */
  private async followAll() {
    while ((await this.followPass()) === 1000);
  }

  private async followPass(): Promise<number> {
    const result = await this.pool.query(
      `SELECT sync_id, nonce, tenant_id, client_id, client_transaction_id, actions, (SELECT nonce FROM clientdb_log WHERE sync_id = $1) AS published_nonce FROM clientdb_log WHERE sync_id > $1 ORDER BY sync_id LIMIT 1000`,
      [this.lastPublished],
    );
    // The last batch this process published isn't in the log any more (restored from a backup, or pruned): the
    // batches kept in memory may not be the log's.
    const kept = this.recentLog.last;
    if (kept && result.rows.length && result.rows[0].published_nonce !== kept.nonce) this.recentLog.clear();
    // Sync ids have no gaps: missing ones were pruned (by another process) before this one published them, and
    // connections that still need them can't continue.
    let expected = this.lastPublished + 1;
    for (const row of result.rows) {
      const syncId = Number(row.sync_id);
      if (syncId > expected) {
        const missing = `log entries ${expected}–${syncId - 1} were pruned before this process delivered them`;
        for (const connection of this.connections) if (connection.cursor < syncId - 1) connection.drop(new Error(missing));
      }
      expected = syncId + 1;
    }
    this.publish(result.rows.map((r) => ({ syncId: Number(r.sync_id), nonce: r.nonce, tenantId: r.tenant_id, clientId: r.client_id, clientTransactionId: r.client_transaction_id, actions: r.actions })));
    return result.rows.length;
  }

  private publish(batches: LogBatch[]) {
    for (const batch of batches) {
      if (batch.syncId <= this.lastPublished) continue;
      this.lastPublished = batch.syncId;
      this.recentLog.append(batch);
      for (const action of batch.actions) {
        if (action.kind === "groups") for (const connection of this.fanout.viewerConnections(batch.tenantId, action.viewerId)) connection.expectGroups(action.add);
      }
      const recipients = this.fanout.recipients(batch);
      if (!recipients.size) continue;
      const projection = new BatchProjection(this.schema, batch, formatPosition(batch.syncId, batch.nonce));
      for (const connection of recipients) connection.enqueue(() => this.deliver(connection, batch, projection));
    }
  }

  private async deliver(connection: Connection, batch: LogBatch, projection: BatchProjection) {
    const changes = batch.actions.filter((action): action is Extract<LogAction, { kind: "groups" }> => action.kind === "groups" && connection.viewerId !== null && action.viewerId === connection.viewerId);
    if (batch.syncId <= connection.cursor) {
      for (const action of changes) connection.unexpect(action.add);
      return;
    }
    connection.cursor = batch.syncId;
    const own = batch.clientId !== null && connection.clientIds.has(batch.clientId) && batch.clientTransactionId;
    const interest = connection.interest;
    if (!changes.length && !own) {
      const actions = projection.actions(connection.groups);
      const kept = interest ? actions.filter((action) => interest.matches(action)) : actions;
      if (kept.length === actions.length) {
        if (actions.length) connection.send(projection.packet(connection.groups));
      } else if (kept.length) connection.send({ syncId: projection.position, actions: kept, confirmed: [] });
      return;
    }
    const out: SyncAction[] = [];
    const added: string[] = [];
    const removed: string[] = [];
    for (const action of changes) {
      const delta = connection.applyGroups(action.add, action.remove, true);
      added.push(...delta.added);
      removed.push(...delta.removed);
      out.push({ type: "groups", add: action.add, remove: action.remove });
    }
    for (const action of projection.actions(connection.groups)) if (!interest || interest.matches(action)) out.push(action);
    const granted = added.length ? await this.grantedRows(connection.tenantId, added, connection.groups, connection.load) : null;
    if (granted) out.push(...granted.actions);
    if (removed.length) this.accessRemoved(connection.session, removed, "rules");
    if (out.length || own) {
      connection.send({ syncId: projection.position, actions: out, confirmed: own ? [batch.clientTransactionId!] : [], ...(granted?.covered.length ? { covered: granted.covered } : {}) });
    }
  }

  /** `Connection.setInterest`, inside the connection's delivery queue. */
  async applyInterest(connection: Connection, matcher: InterestMatcher): Promise<void> {
    const from = matcher.interest.from === undefined ? null : parsePosition(matcher.interest.from);
    if (from === null && matcher.interest.from !== undefined) throw new ResetRequired("the interest's position is not one this server issued");
    if (from && from.syncId < connection.cursor) {
      const actions = await this.withTenant(
        connection.tenantId,
        async (client) => {
          const problem = await this.resumeProblem(client, from, connection.cursor);
          if (problem) throw new ResetRequired(problem);
          const log = await this.logRange(client, connection.tenantId, from.syncId, connection.cursor, connection.groups, new Set());
          return compactLog(this.schema, log.actions, connection.groups).filter((action) => action.type !== "invalidate" && matcher.matches(action));
        },
        "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY",
      );
      if (actions.length) connection.send({ syncId: null, actions, confirmed: [] });
    }
    connection.interest = matcher;
  }

  /**
   * Applies a live connection's re-checked session (same viewer and tenant): its claims and read-only flag.
   * Lost claims send a group delta (the client drops rows it could read only through them), gained ones the
   * group delta and the rows of the new groups. Resolves once the delta was sent.
   */
  updateSession(connection: Connection, session: Session): Promise<void> {
    if (session.viewer !== connection.viewerId || session.tenant !== connection.tenantId) throw new Error("updateSession: a connection's viewer and tenant never change");
    assertLoadAllowed(session, connection.load);
    const after = claimGroups(this.plan, session.claims);
    connection.expectGroups(after);
    return connection.enqueue(async () => {
      const before = claimGroups(this.plan, connection.session.claims);
      connection.session = session;
      const remove = before.filter((group) => !after.includes(group));
      const add = after.filter((group) => !before.includes(group));
      connection.applyGroups(add, remove, false);
      connection.unexpect(after);
      if (!add.length && !remove.length) return;
      const actions: SyncAction[] = [{ type: "groups", add, remove }];
      const granted = add.length ? await this.grantedRows(connection.tenantId, add, connection.groups, connection.load) : null;
      if (granted) actions.push(...granted.actions);
      if (remove.length) this.accessRemoved(session, remove, "claim");
      connection.send({ syncId: null, actions, ...(granted?.covered.length ? { covered: granted.covered } : {}) });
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

  private accessRemoved(session: Session, groups: readonly string[], reason: AccessRemovedEvent["reason"]) {
    this.callHook("onAccessRemoved", this.options.hooks?.onAccessRemoved, { session, groups: [...groups].sort(), reason });
  }

  /** The models a bootstrap sends. */
  eagerModels(): string[] {
    return Object.values(this.schema.meta)
      .filter((m) => this.syncs(m.name) && m.load === "eager")
      .map((m) => m.name);
  }

  /** The models a client loading as `load` holds whole: what its bootstrap and newly granted groups send. */
  wholeModels(load: LoadMode): string[] {
    if (load === "lazy") return [];
    if (load === "schema") return this.eagerModels();
    return Object.values(this.schema.meta)
      .filter((m) => this.syncs(m.name))
      .map((m) => m.name);
  }

  readonly stats = { snapshotHits: 0, snapshotMisses: 0 };

  /** The session as reported to clients (`meta`, WebSocket `hello` and `session`). */
  sessionState(session: Session): SessionState {
    return {
      viewer: session.viewer === null ? null : { model: this.permissions.viewerModel, id: session.viewer },
      claims: session.claims,
      readOnly: session.readOnly,
    };
  }

  /** A snapshot chunk row: every value, the revision and the routing (`[...values, revision, groups, fieldReaders]`), masked per viewer when served. */
  private chunkRow(model: string, record: StoredRecord): unknown[] {
    return [...rowArray(this.schema, model, record.row), record.revision, record.groups, record.fieldReaders];
  }

  /** A loader for one response of the viewer, in the caller's read-only transaction (see `RowLoader`). */
  rowLoader(client: Queryable, tenantId: string, groups: readonly string[], delivered?: ReadonlySet<string>): RowLoader {
    return new RowLoader({
      schema: this.schema,
      tables: this.tables,
      syncs: (model) => this.syncs(model),
      eagerChildren: (model) => this.eagerChildren.get(model) ?? [],
      client,
      tenantId,
      groups,
      cascadeLimit: this.options.cascadeRowLimit ?? 5_000,
      delivered,
    });
  }

  /** Runs `fn` with a `RowLoader` for the session over one consistent read-only snapshot, and the snapshot's log position. */
  async withLoader<T>(session: Session, fn: (loader: RowLoader, position: string) => Promise<T>): Promise<T> {
    return this.withTenant(
      session.tenant,
      async (client) => {
        const { position } = await this.headPosition(client);
        return fn(this.rowLoader(client, session.tenant, await this.sessionGroups(session, client)), position);
      },
      "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY",
    );
  }

  /**
   * Streams a bootstrap: meta (sync id, groups, schema hash), then rows per eager model in batches, then the
   * rows of `eager: true` relations under them and the load keys those complete (`covered`). With a snapshot
   * store, eager rows come from per-group chunks that are valid while no action has touched the group since
   * the chunk was built.
   */
  async *bootstrap(session: Session, options: BootstrapOptions = {}): AsyncGenerator<BootstrapMessage> {
    const tenantId = session.tenant;
    const load = options.load ?? "schema";
    assertLoadAllowed(session, load);
    if (options.sequenceInline !== false) await this.sequenceNow();
    const batchSize = options.batchSize ?? 2000;
    const wholeModels = this.wholeModels(load);
    const models = wholeModels.filter((model) => !options.models || options.models.includes(model));
    const client = await this.pool.connect();
    let committed = false;
    try {
      await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
      await client.query(`SELECT set_config('clientdb.tenant', $1, true)`, [this.tenantScope(tenantId)]);
      const { head, position } = await this.headPosition(client);
      const groups = await this.sessionGroups(session, client);
      const visible = new Set(groups);
      yield { t: "meta", protocol: PROTOCOL_VERSION, syncId: position, groups, schemaHash: this.schema.hash, ...this.sessionState(session) };
      const store = this.options.snapshotStore;
      const counts = new Map<string, number>();
      const roots: CascadeRoots[] = [];
      for (const model of models) {
        const meta = this.schema.meta[model]!;
        const ids: string[] = [];
        if (store) {
          const sent = new Set<string>();
          const touches = await client.query(`SELECT group_key, last_sync_id FROM clientdb_group_touch WHERE tenant_id = $1 AND group_key = ANY($2)`, [tenantId, groups]);
          const touchedAt = new Map(touches.rows.map((r) => [r.group_key as string, Number(r.last_sync_id)]));
          for (const group of groups) {
            const key = `${tenantId}/${model}/${group}`;
            let chunk = await store.get(key);
            if (chunk && chunk.syncId >= (touchedAt.get(group) ?? 0)) this.stats.snapshotHits++;
            else {
              this.stats.snapshotMisses++;
              const records = await this.tables.selectByGroups(client, tenantId, model, [group]);
              chunk = { syncId: head, rows: records.map((record) => this.chunkRow(model, record)) };
              await store.put(key, chunk);
            }
            const fields = meta.fieldNames.length;
            const out: unknown[][] = [];
            for (const row of chunk.rows) {
              const id = row[0] as string;
              const routing: Routing = { groups: row[fields + 1] as string[], fieldReaders: row[fields + 2] as FieldReaders };
              if (sent.has(id) || !isVisible(routing.groups, visible)) continue;
              sent.add(id);
              ids.push(id);
              out.push(viewerWireRow(meta, row.slice(0, fields), row[fields] as number, routing, visible));
              if (out.length >= batchSize) yield { t: "rows", model, rows: out.splice(0) };
            }
            if (out.length) yield { t: "rows", model, rows: out };
          }
        } else {
          for await (const batch of this.tables.scanByGroups(client, tenantId, model, groups, batchSize)) {
            const visibleRecords = batch.filter((record) => isVisible(record.groups, visible));
            for (const record of visibleRecords) ids.push(String(record.row.id));
            if (visibleRecords.length) yield { t: "rows", model, rows: visibleRecords.map((record) => viewerWireRow(meta, rowArray(this.schema, model, record.row), record.revision, record, visible)) };
          }
        }
        counts.set(model, ids.length);
        roots.push({ model, ids });
        yield { t: "done", model };
      }
      if (roots.length && !options.models) {
        const loader = this.rowLoader(client, tenantId, groups, new Set(wholeModels));
        await loader.cascade(roots);
        const byModel = new Map<string, unknown[][]>();
        for (const row of loader.rows) {
          let rows = byModel.get(row.model);
          if (!rows) byModel.set(row.model, (rows = []));
          rows.push(loader.wireRow(row));
        }
        for (const [model, rows] of byModel) {
          counts.set(model, (counts.get(model) ?? 0) + rows.length);
          for (let i = 0; i < rows.length; i += batchSize) yield { t: "rows", model, rows: rows.slice(i, i + batchSize) };
        }
        if (loader.covered.length) yield { t: "covered", covered: loader.covered };
      }
      await client.query("COMMIT");
      committed = true;
      this.warnLargeBootstrap(session, counts, load);
      yield { t: "end" };
    } finally {
      // Also when the consumer stops reading: a closed response ends the generator at a `yield`, mid-transaction.
      if (!committed) await client.query("ROLLBACK").catch(() => {});
      client.release();
    }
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
   * The rows newly granted groups make visible to a client loading as `load`: the rows in `added` of the models it
   * holds whole (`wholeModels`: none for `"lazy"`, which loads them again when read) or whose restricted fields `added`
   * reveals, and the eager-relation cascade under them, as for any load. `covered` lists the load keys the cascade
   * delivered completely.
   */
  private async grantedRows(tenantId: string, added: readonly string[], groups: ReadonlySet<string>, load: LoadMode, client?: PoolClient): Promise<LoadResult> {
    const wholeModels = this.wholeModels(load);
    if (wholeModels.length === 0) return { actions: [], covered: [] };
    if (!client) return this.withTenant(tenantId, (own) => this.grantedRows(tenantId, added, groups, load, own), "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    const loader = this.rowLoader(client, tenantId, [...groups], new Set(wholeModels));
    const roots: CascadeRoots[] = [];
    for (const model of wholeModels) {
      const ids = new Set(loader.addRoots(model, await this.tables.selectByGroups(client, tenantId, model, added)));
      // Rows already delivered whose restricted fields the new groups reveal come again, with those fields.
      if (this.schema.meta[model]!.restrictedFields.length) for (const id of loader.addRoots(model, await this.tables.selectRevealed(client, tenantId, model, added))) ids.add(id);
      roots.push({ model, ids: [...ids] });
    }
    await loader.cascade(roots);
    return loader.result();
  }

  /** The session's groups: those the viewer's rules give them, and those of its claims. */
  async sessionGroups(session: Session, client?: PoolClient): Promise<string[]> {
    if (!client) return this.withTenant(session.tenant, (own) => this.sessionGroups(session, own), "BEGIN READ ONLY");
    await this.assertServingPlan(client);
    const router = new Router(this.permissions, this.plan, new PgAccess(client, this.schema, session.tenant, false, this.tables));
    const groups = await router.viewerGroups(session.viewer);
    return session.claims.length ? [...groups, ...claimGroups(this.plan, session.claims)].sort() : groups;
  }

  /**
   * Connects a live client. Resuming (`since`) from a position the server can't catch up from throws
   * `ResetRequired`: the client loads afresh and connects again. A load mode beyond the session's throws `NotAllowedError`.
   */
  async connect(options: ConnectOptions): Promise<Connection> {
    assertLoadAllowed(options.session, options.load ?? "schema");
    const connection = new Connection(this, options);
    this.connections.add(connection);
    this.fanout.add(connection);
    let reset: string | null = null;
    let failure: { error: unknown } | null = null;
    await connection.enqueue(async () => {
      const session = connection.session;
      let client: PoolClient | null = null;
      try {
        client = await this.pool.connect();
        await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
        await client.query(`SELECT set_config('clientdb.tenant', $1, true)`, [this.tenantScope(session.tenant)]);
        const { head, position } = await this.headPosition(client);
        const since = options.since == null ? null : parsePosition(options.since);
        reset = options.since == null ? null : await this.resumeProblem(client, since, head);
        const interest = options.interest ? new InterestMatcher(this.schema, options.interest) : null;
        const from = since ? await this.interestFrom(client, interest, head) : null;
        if (typeof from === "string") reset ??= from;
        if (reset) {
          await client.query("COMMIT");
          return;
        }
        const groups = await this.sessionGroups(session, client);
        connection.setGroups(groups);
        const caught = await this.catchUp(client, {
          session,
          load: connection.load,
          since: since?.syncId ?? null,
          head,
          groups,
          knownGroups: options.since == null ? [] : (options.knownGroups ?? []),
          clientIds: connection.clientIds,
          pending: [],
          interest,
          from: typeof from === "number" ? from : null,
        });
        connection.interest = interest;
        connection.cursor = head;
        await client.query("COMMIT");
        connection.send({ syncId: position, actions: caught.actions, confirmed: caught.confirmed, ...(caught.covered.length ? { covered: caught.covered } : {}) });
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
    if (reset) {
      connection.close();
      throw new ResetRequired(reset);
    }
    return connection;
  }

  /** The head (inside the caller's snapshot) and its position. */
  private async headPosition(client: Queryable): Promise<{ head: number; position: string }> {
    const row = (await client.query(`SELECT h.head, l.nonce FROM clientdb_head h LEFT JOIN clientdb_log l ON l.sync_id = h.head WHERE h.id = 1`)).rows[0];
    const head = Number(row.head);
    return { head, position: formatPosition(head, row.nonce ?? "") };
  }

  /**
   * Null when the log holds the entry at `since` (the position itself, with its nonce) and every entry after it
   * (inside the caller's snapshot, at `head`); otherwise why the client must load afresh. The log is a contiguous
   * range ending at `head`; `pruneLog` deletes from the oldest on and keeps the entry before the oldest it must keep.
   */
  private async resumeProblem(client: Queryable, since: { syncId: number; nonce: string } | null, head: number): Promise<string | null> {
    if (since === null) return "the client's position is not one this server issued";
    if (since.syncId > head) return "the client is ahead of the server log (restored from a backup?)";
    const oldest = (await client.query(`SELECT min(sync_id) AS oldest FROM clientdb_log`)).rows[0].oldest;
    if (since.syncId === 0) return oldest === null || Number(oldest) === 1 ? null : "the server pruned its log past the client's position (retention.log)";
    if (oldest === null || since.syncId < Number(oldest)) return "the server pruned its log past the client's position (retention.log)";
    const entry = (await client.query(`SELECT nonce FROM clientdb_log WHERE sync_id = $1`, [since.syncId])).rows[0];
    return entry?.nonce === since.nonce ? null : "the server log no longer holds the client's position (restored from a backup?)";
  }

  /**
   * Actions that bring a client loading as `load` from `since` (null: nothing, a first connection) to `head` (inside
   * the caller's REPEATABLE READ snapshot): group delta, rows of newly granted groups with their eager-relation cascade
   * (and the load keys it completes; see `grantedRows`), the log range compacted to the latest action per row, and confirmations for
   * the client's transactions (by client id in the range, or `pending` ids that are committed and already sequenced).
   */
  async catchUp(
    client: PoolClient,
    input: {
      session: Session;
      load: LoadMode;
      since: number | null;
      head: number;
      groups: readonly string[];
      knownGroups: readonly string[];
      clientIds: ReadonlySet<string>;
      pending: readonly string[];
      /** The client's interest: row actions of the log range it doesn't keep are left out. */
      interest?: InterestMatcher | null;
      /** `Interest.from` (when before `since`): the log range starts there. */
      from?: number | null;
    },
  ): Promise<{ actions: SyncAction[]; confirmed: string[]; covered: LoadKey[] }> {
    const tenantId = input.session.tenant;
    const current = new Set(input.groups);
    const known = new Set(input.knownGroups);
    const add = input.groups.filter((g) => !known.has(g));
    const remove = [...known].filter((g) => !current.has(g));
    const actions: SyncAction[] = [{ type: "groups", add, remove }];
    const granted = add.length ? await this.grantedRows(tenantId, add, current, input.load, client) : null;
    if (granted) actions.push(...granted.actions);
    const claimsLost = remove.filter((group) => isClaimGroup(this.plan, group));
    const rulesLost = remove.filter((group) => !isClaimGroup(this.plan, group));
    if (claimsLost.length) this.accessRemoved(input.session, claimsLost, "claim");
    if (rulesLost.length) this.accessRemoved(input.session, rulesLost, "rules");
    const covered = granted ? [...granted.covered] : [];
    if (input.since === null) return { actions, confirmed: [], covered };
    const start = input.from != null && input.from < input.since ? input.from : input.since;
    const log = await this.logRange(client, tenantId, start, input.head, current, input.clientIds);
    const confirmed = new Set<string>(log.confirmed);
    if (input.pending.length) {
      // Committed and already sequenced (no longer in the outbox): its effects are at or below head.
      const done = await client.query(
        `SELECT t.client_transaction_id FROM clientdb_transactions t WHERE t.tenant_id = $1 AND t.client_id = ANY($2) AND t.client_transaction_id = ANY($3)
         AND NOT EXISTS (SELECT 1 FROM clientdb_outbox o WHERE o.client_id = t.client_id AND o.client_transaction_id = t.client_transaction_id)`,
        [tenantId, [...input.clientIds], input.pending],
      );
      for (const row of done.rows) confirmed.add(row.client_transaction_id);
    }
    const interest = input.interest;
    for (const action of compactLog(this.schema, log.actions, current)) if (!interest || interest.matches(action)) actions.push(action);
    return { actions, confirmed: [...confirmed], covered };
  }

  /**
   * `Interest.from` as a sync id to catch up from, null without one, or why the server can't catch the client up from
   * it (the client loads afresh).
   */
  private async interestFrom(client: Queryable, interest: InterestMatcher | null, head: number): Promise<number | string | null> {
    if (interest?.interest.from === undefined) return null;
    const from = parsePosition(interest.interest.from);
    const problem = await this.resumeProblem(client, from, head);
    return problem ?? from!.syncId;
  }

  /**
   * The tenant's log actions with `since < syncId <= head` and the transactions of `clientIds` among them. From
   * memory when this process published the whole range: then only the actions `compactLog` can turn into
   * something for a viewer of `groups`.
   */
  private async logRange(client: PoolClient, tenantId: string, since: number, head: number, groups: ReadonlySet<string>, clientIds: ReadonlySet<string>): Promise<{ actions: readonly LogAction[]; confirmed: readonly string[] }> {
    const recent = this.recentLog.select(tenantId, since, head, groups, clientIds);
    if (recent) return recent;
    const log = await client.query(`SELECT client_id, client_transaction_id, actions FROM clientdb_log WHERE tenant_id = $1 AND sync_id > $2 AND sync_id <= $3 ORDER BY sync_id`, [tenantId, since, head]);
    const actions: LogAction[] = [];
    const confirmed: string[] = [];
    for (const row of log.rows) {
      actions.push(...(row.actions as LogAction[]));
      if (clientIds.has(row.client_id) && row.client_transaction_id) confirmed.push(row.client_transaction_id);
    }
    return { actions, confirmed };
  }

  /**
   * HTTP pull (socket-free mode): optional pushes first, inline sequencing, then a streamed catch-up from
   * `since`. Messages: `meta`, `actions` chunks, `end` (with sync id, confirmations, rejections), or `reset`
   * when the server can't catch the client up (see `ResetRequired`) and it must bootstrap again; its pushes are
   * then refused unapplied, to be sent again from the new position. A load mode beyond the session's throws
   * `NotAllowedError` before anything is applied.
   */
  async *pull(input: {
    session: Session;
    /** The client's load mode (default `"schema"`): see `ConnectOptions.load`. */
    load?: LoadMode;
    clientId: string;
    since: string;
    knownGroups: readonly string[];
    clientIds?: readonly string[];
    pending?: readonly string[];
    transactions?: readonly WireTransaction[];
    /** `PullRequest.interest`: row changes of lazy models the client doesn't keep are left out. */
    interest?: Interest;
    sequenceInline?: boolean;
    chunkSize?: number;
  }): AsyncGenerator<PullMessage> {
    const load = input.load ?? "schema";
    assertLoadAllowed(input.session, load);
    const rejected: TransactionRejection[] = [];
    const interest = input.interest ? new InterestMatcher(this.schema, input.interest) : null;
    const clientIds = new Set([input.clientId, ...(input.clientIds ?? [])]);
    const since = parsePosition(input.since);
    if (input.transactions?.length) {
      // A client the server can't catch up loads afresh and sends again: refuse its transactions unapplied.
      const behind = await this.withTenant(input.session.tenant, async (client) => {
        const head = Number((await client.query(`SELECT head FROM clientdb_head WHERE id = 1`)).rows[0].head);
        const from = await this.interestFrom(client, interest, head);
        return (await this.resumeProblem(client, since, head)) ?? (typeof from === "string" ? from : null);
      }, "BEGIN READ ONLY");
      if (behind) {
        yield { t: "reset", reason: behind };
        return;
      }
    }
    for (const tx of input.transactions ?? []) {
      clientIds.add(tx.clientId);
      const result = await this.mutate({ session: input.session, clientId: tx.clientId || input.clientId }, tx);
      if (!result.ok) rejected.push(result.rejection);
    }
    if (input.sequenceInline !== false) await this.sequenceNow();
    const client = await this.pool.connect();
    let committed = false;
    try {
      await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
      await client.query(`SELECT set_config('clientdb.tenant', $1, true)`, [this.tenantScope(input.session.tenant)]);
      const { head, position } = await this.headPosition(client);
      const from = await this.interestFrom(client, interest, head);
      const reset = (await this.resumeProblem(client, since, head)) ?? (typeof from === "string" ? from : null);
      if (reset || since === null) {
        await client.query("COMMIT");
        committed = true;
        yield { t: "reset", reason: reset ?? "" };
        return;
      }
      const groups = await this.sessionGroups(input.session, client);
      yield { t: "meta", protocol: PROTOCOL_VERSION, syncId: position, groups, schemaHash: this.schema.hash, ...this.sessionState(input.session) };
      const pending = [...(input.pending ?? []), ...(input.transactions ?? []).map((tx) => tx.clientTransactionId)];
      const { actions, confirmed, covered } = await this.catchUp(client, {
        session: input.session,
        load,
        since: since.syncId,
        head,
        groups,
        knownGroups: input.knownGroups,
        clientIds,
        pending,
        interest,
        from: typeof from === "number" ? from : null,
      });
      await client.query("COMMIT");
      committed = true;
      const size = input.chunkSize ?? 1000;
      for (let i = 0; i < actions.length; i += size) yield { t: "actions", actions: actions.slice(i, i + size), ...(i === 0 && covered.length ? { covered } : {}) };
      yield { t: "end", syncId: position, confirmed: confirmed.filter((id) => !rejected.some((r) => r.clientTransactionId === id)), rejected };
    } finally {
      // Also when the consumer stops reading: a closed response ends the generator at a `yield`, mid-transaction.
      if (!committed) await client.query("ROLLBACK").catch(() => {});
      client.release();
    }
  }

  /** HTTP push: applies transactions (idempotent per client and transaction id), then sequences inline. */
  async push(input: { session: Session; clientId: string; transactions: readonly WireTransaction[]; sequenceInline?: boolean }): Promise<PushResult[]> {
    const results: PushResult[] = [];
    for (const tx of input.transactions) {
      const result = await this.mutate({ session: input.session, clientId: tx.clientId || input.clientId }, tx);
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
   * Rows of a model visible to the viewer: `field = key` for one of the model's load keys (`id`, unique fields,
   * foreign keys), or all rows when `field` is null (whole-model reads, reloads after `invalidate`), with the
   * rows of their `eager: true` relations. Loads by other fields are ignored. A session with `load: "lazy"` may not
   * load a whole model (`NotAllowedError`).
   */
  async partial(session: Session, model: string, field: string | null, key: unknown): Promise<LoadResult> {
    return this.partialMany(session, [{ model, field, key }]);
  }

  /**
   * `partial` for several loads at once (a client's reads in one tick): one snapshot, rows deduplicated, one
   * cascade row limit. `covered` lists every load key the answer completes, the requested ones included.
   */
  async partialMany(session: Session, loads: readonly LoadKey[], options: { sequenceInline?: boolean } = {}): Promise<LoadResult> {
    if (session.load === "lazy" && loads.some((load) => load.field === null)) {
      const whole = loads.find((load) => load.field === null)!;
      throw new NotAllowedError("load", `this session loads lazily (load: "lazy" in session()), so it can't load every ${whole.model} at once: read rows by id, a unique field or a relation, or query`);
    }
    if (options.sequenceInline !== false) await this.sequenceNow();
    return this.withLoader(session, async (loader, syncId) => {
      await loader.load(loads);
      return { ...loader.result(), syncId };
    });
  }

  /**
   * One page of a server query (`POST …/query`): rows of `request.model` the viewer may read that match
   * `where`, in order, at most `limit`, after `after`; with the rows of their `eager: true` relations. The
   * model's `query` rules say which fields and operators `where` may use and the largest `limit`; a request
   * outside them throws a `RequestError`.
   */
  async query(session: Session, request: QueryRequest, options: { sequenceInline?: boolean } = {}): Promise<QueryResult> {
    const query = this.checkQuery(request);
    if (options.sequenceInline !== false) await this.sequenceNow();
    return this.withLoader(session, async (loader, syncId) => {
      const { ids, cursor } = await loader.query(request.model, query);
      return { ...loader.result(), syncId, ids, cursor };
    });
  }

  /**
   * Repairs rows a backend wrote without clientdb noticing (`POST …/force-sync`): reads the requested rows and their
   * eager-relation children from the database, records every one that differs from its synced copy as a change (every
   * client that can see it receives it), and routes every checked row and the memberships it defines again. Answers
   * with the requested rows and their cascade as the viewer reads them after the repair: `repaired` lists the rows
   * among them that were out of date, `missing` the requested ids it doesn't hold (missing and hidden alike). Needs
   * `forceSync: true` on the session (`NotAllowedError`); at most `FORCE_SYNC_MAX_IDS` ids, and one call per viewer
   * at a time in this process.
   */
  async forceSync(session: Session, request: ForceSyncRequest, options: { sequenceInline?: boolean } = {}): Promise<ForceSyncResult> {
    if (!session.forceSync) throw new NotAllowedError("forceSync", "this session may not force sync rows: return forceSync: true from session() for the sessions that may");
    const { model, ids } = this.checkForceSync(request);
    const key = `${session.tenant}\u0000${session.viewer ?? ""}`;
    const run = (this.forceSyncs.get(key) ?? Promise.resolve())
      .catch(() => {})
      .then(() => this.repair(session, model, ids, options));
    this.forceSyncs.set(key, run);
    try {
      return await run;
    } finally {
      if (this.forceSyncs.get(key) === run) this.forceSyncs.delete(key);
    }
  }

  /** The last `forceSync` of each viewer (`tenant\0viewer`): the next one waits for it. */
  private readonly forceSyncs = new Map<string, Promise<unknown>>();

  private checkForceSync(request: ForceSyncRequest): { model: string; ids: string[] } {
    if (typeof request !== "object" || request === null) throw new RequestError("Validation", "the body must be { model, ids }");
    const { model, ids } = request;
    if (typeof model !== "string" || !this.syncs(model)) throw new RequestError("Validation", `Unknown model ${JSON.stringify(model)}`);
    if (!Array.isArray(ids) || ids.length === 0 || ids.some((id) => typeof id !== "string" || id === "")) throw new RequestError("Validation", "ids must be a non-empty list of row ids");
    if (ids.length > FORCE_SYNC_MAX_IDS) throw new RequestError("Validation", `forceSync takes at most ${FORCE_SYNC_MAX_IDS} ids, not ${ids.length}`);
    return { model, ids: [...new Set(ids as string[])] };
  }

  private async repair(session: Session, model: string, ids: readonly string[], options: { sequenceInline?: boolean }): Promise<ForceSyncResult> {
    const tenantId = session.tenant;
    let repaired: ReadonlySet<string>;
    try {
      repaired = await this.withTenant(tenantId, async (client) => {
        const writer = new TxWriter(this as unknown as SyncEngine, new PgAccess(client, this.schema, tenantId, true, this.tables), systemSession(tenantId), true);
        await writer.recheck(await this.forceSyncRows(client, tenantId, model, ids));
        const actions = await writer.finish();
        if (actions.length) await client.query(`INSERT INTO clientdb_outbox (tenant_id, client_id, client_transaction_id, actions) VALUES ($1, NULL, NULL, $2::jsonb) ${this.wakeSequencer}`, [tenantId, JSON.stringify(actions)]);
        return writer.repaired;
      });
    } catch (error) {
      if (isTransient(error) && !(error instanceof Unavailable)) throw new Unavailable(`the database failed repairing ${model} rows; retry`, { cause: error });
      throw error;
    }
    this.wake();
    if (options.sequenceInline !== false) await this.sequenceNow();
    return this.withLoader(session, async (loader) => {
      await loader.load(ids.map((id) => ({ model, field: "id", key: id })));
      const delivered = loader.rows.map((row) => ({ model: row.model, id: String(row.record.row.id) }));
      const held = new Set(delivered.filter((row) => row.model === model).map((row) => row.id));
      return {
        ...loader.result(),
        repaired: delivered.filter((row) => repaired.has(`${row.model}:${row.id}`)),
        missing: ids.filter((id) => !held.has(id)),
      };
    });
  }

  /**
   * The rows `forceSync` checks: the requested ones and, down `eager: true` relations (the rows a load of them
   * cascades to), their children in the table or among the synced copies, at most `cascadeRowLimit` of them.
   */
  private async forceSyncRows(client: Queryable, tenantId: string, model: string, ids: readonly string[]): Promise<{ model: string; id: string }[]> {
    const rows = ids.map((id) => ({ model, id }));
    const seen = new Set(rows.map((row) => `${row.model}:${row.id}`));
    let remaining = this.options.cascadeRowLimit ?? 5_000;
    const descend = async (parent: string, parentIds: readonly string[], path: readonly string[]): Promise<void> => {
      for (const child of this.eagerChildren.get(parent) ?? []) {
        if (path.includes(child.model) || remaining <= 0) continue;
        const found = await this.tables.referencingIds(client, tenantId, child.model, child.relation.fk, parentIds);
        const childIds = found.filter((id) => !seen.has(`${child.model}:${id}`)).slice(0, remaining);
        remaining -= childIds.length;
        for (const id of childIds) {
          seen.add(`${child.model}:${id}`);
          rows.push({ model: child.model, id });
        }
        if (childIds.length) await descend(child.model, childIds, [...path, child.model]);
      }
    };
    await descend(model, ids, [model]);
    return rows;
  }

  private checkQuery(request: QueryRequest): TableQuery {
    if (typeof request !== "object" || request === null) throw new RequestError("Validation", "the body must be a query: { model, where, orderBy, limit, after }");
    const { model, where, orderBy, limit, after } = request;
    const meta = typeof model === "string" && this.syncs(model) ? this.schema.meta[model] : undefined;
    if (!meta) throw new RequestError("Validation", `Unknown model ${JSON.stringify(model)}`);
    const rules = this.permissions.query(model);
    if (!rules) throw new RequestError("Forbidden", `${model} can't be queried: add \`query: { fields, maxLimit }\` to defineModelRules(schema, "${model}", …)`);
    if (!Number.isInteger(limit) || limit < 1) throw new RequestError("Validation", `limit must be a positive integer`);
    if (limit > rules.maxLimit) throw new RequestError("Validation", `limit ${limit} is over ${model}'s query.maxLimit (${rules.maxLimit})`);
    if (!Array.isArray(where)) throw new RequestError("Validation", "where must be a list of conditions");
    for (const condition of where) {
      try {
        validateCondition(meta, condition);
      } catch (error) {
        throw new RequestError("Validation", error instanceof Error ? error.message : String(error));
      }
      const allowed = rules.fields[condition.field];
      if (!allowed) throw new RequestError("Forbidden", `${model}.${condition.field} isn't queryable: list it in ${model}'s query.fields`);
      if (!allowed.includes(condition.op)) throw new RequestError("Forbidden", `"${condition.op}" on ${model}.${condition.field} isn't allowed: its query.fields allow ${allowed.map((op) => `"${op}"`).join(", ")}`);
    }
    if (orderBy !== null && orderBy !== undefined) {
      const [field, direction] = Array.isArray(orderBy) ? orderBy : [];
      const kind = typeof field === "string" ? meta.fields[field]?.kind : undefined;
      if (!kind || !isOrderable(kind)) throw new RequestError("Validation", `can't order ${model} by ${JSON.stringify(field)}`);
      if (meta.restrictedFields.includes(field as string)) throw new RequestError("Forbidden", `${model}.${field} is restricted, so queries can't order by it`);
      if (direction !== "asc" && direction !== "desc") throw new RequestError("Validation", `orderBy direction must be "asc" or "desc"`);
    }
    if (after !== null && after !== undefined) {
      if (typeof after !== "object" || typeof after.id !== "string") throw new RequestError("Validation", "after must be a cursor from a previous page: { value, id }");
      try {
        assertFieldValue(meta, orderBy ? orderBy[0] : "id", orderBy ? after.value : after.id, orderBy !== null && orderBy !== undefined);
      } catch (error) {
        throw new RequestError("Validation", error instanceof Error ? error.message : String(error));
      }
    }
    return { where, orderBy: orderBy ?? null, after: after ?? null, limit };
  }


  /**
   * Applies one client transaction for the session (idempotent per client and transaction id). A read-only
   * session's transactions are refused (`ReadOnly`) before anything is read or written. `system` skips every
   * permission check (seeding, server jobs).
   */
  async mutate(
    input: { readonly session: Session; readonly clientId: string | null },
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
    for (let attempt = 0; ; attempt++) {
      let client: PoolClient | null = null;
      let writer: TxWriter | null = null;
      try {
        client = await this.pool.connect();
        await client.query("BEGIN");
        // `clientdb.writer`: the capture triggers skip the engine's own writes (they are logged here).
        await client.query(`SELECT set_config('clientdb.tenant', $1, true), set_config('clientdb.writer', 'engine', true)`, [session.tenant]);
        if (clientId && !system) {
          // Idempotency: a client resending after a reconnect must not apply a transaction twice.
          const fresh = await client.query(
            `INSERT INTO clientdb_transactions (tenant_id, client_id, client_transaction_id, head) SELECT $1, $2, $3, head FROM clientdb_head WHERE id = 1 ON CONFLICT DO NOTHING RETURNING 1`,
            [session.tenant, clientId, tx.clientTransactionId],
          );
          if (fresh.rowCount === 0) {
            await client.query("ROLLBACK");
            return { ok: true, duplicate: true };
          }
          // Its id isn't kept: either it is new, or it was applied before `pruneTransactions` deleted it. Read after the insert,
          // so a prune that deleted the id has committed its horizon too.
          const horizon = Number((await client.query(`SELECT transactions_horizon FROM clientdb_head WHERE id = 1`)).rows[0].transactions_horizon);
          const base = parsePosition(tx.base);
          if (horizon > 0 && (base === null || base.syncId < horizon)) {
            await client.query("ROLLBACK");
            return refuse("Stale", "the server may have applied this transaction already and no longer keeps its id (retention.transactions); it was not applied again", null);
          }
        }
        writer = new TxWriter(this, new PgAccess(client, this.schema, session.tenant, true, this.tables), session, system);
        for (const op of tx.operations) await writer.apply(op);
        const actions = await writer.finish();
        if (actions.length || clientId) {
          await client.query(`INSERT INTO clientdb_outbox (tenant_id, client_id, client_transaction_id, actions) VALUES ($1, $2, $3, $4) ${this.wakeSequencer}`, [session.tenant, clientId, tx.clientTransactionId, JSON.stringify(actions)]);
        }
        await client.query("COMMIT");
        this.wake();
        return { ok: true };
      } catch (error) {
        await client?.query("ROLLBACK").catch(() => {});
        if (error instanceof Rejection) return refuse(error.code, error.message, writer?.at ?? null, error.failedBranches);
        const code = (error as { code?: string }).code;
        if (code && RETRYABLE.has(code) && attempt < 5) continue;
        if (error instanceof Unavailable) throw error;
        // Whether a lost COMMIT applied is unknown: the resend is deduplicated by its transaction id.
        if (isTransient(error)) throw new Unavailable(`the database failed applying transaction ${tx.clientTransactionId}; retry`, { cause: error });
        const refused = databaseRefusal(error);
        if (!refused) console.error(`clientdb: transaction ${tx.clientTransactionId} failed`, error);
        const at = writer?.at ?? null;
        const where = at?.model ? ` (${at.operation} ${at.model})` : "";
        return refuse(refused?.code ?? "Validation", `${refused?.message ?? "the server couldn't apply this transaction"}${where}`, at);
      } finally {
        client?.release();
      }
    }
  }

  /**
   * Syncs rows the app wrote itself (Prisma Client, raw SQL), by id: `{ project: [id], member: ids }`. Pass
   * the app's transaction as `transaction` (a `pg` client, or `prismaExecutor(tx)`) so the sync log commits with the
   * write; without it the engine records the change in its own transaction, after yours. With the capture
   * triggers (`npx clientdb-prisma triggers`) this happens automatically. Returns the number of log actions.
   */
  async changed(rows: ChangedRows<S>, options: { transaction?: Queryable; tenant?: string } = {}): Promise<number> {
    const tenantId = options.tenant ?? "default";
    const changes = Object.entries(rows as Record<string, readonly string[] | undefined>).flatMap(([model, ids]) => (ids ?? []).map((id) => ({ model, id })));
    if (!options.transaction) return this.withTenant(tenantId, (client) => this.recordChanges(client, tenantId, changes));
    await options.transaction.query(`SELECT set_config('clientdb.tenant', $1, true)`, [this.tenantScope(tenantId)]);
    return this.recordChanges(options.transaction, tenantId, changes);
  }

  private async changeActions(q: Queryable, tenantId: string, changes: readonly { readonly model: string; readonly id: string }[]): Promise<LogAction[]> {
    const writer = new TxWriter(this as unknown as SyncEngine, new PgAccess(q, this.schema, tenantId, true, this.tables), systemSession(tenantId), true);
    for (const change of changes) if (!this.schema.meta[change.model]) throw new Error(`Unknown model "${change.model}"`);
    await writer.recordExternal(changes);
    return writer.finish();
  }

  private async recordChanges(q: Queryable, tenantId: string, changes: readonly { readonly model: string; readonly id: string }[]): Promise<number> {
    const actions = await this.changeActions(q, tenantId, changes);
    if (actions.length) await q.query(`INSERT INTO clientdb_outbox (tenant_id, client_id, client_transaction_id, actions) VALUES ($1, NULL, NULL, $2::jsonb) ${this.wakeSequencer}`, [tenantId, JSON.stringify(actions)]);
    this.wake();
    return actions.length;
  }

  /**
   * Turns every row recorded by the capture triggers (`clientdb_changes`) into sync-log entries, in batches of
   * `batchSize` (every sequencing step takes one batch: in requests and in `start()`'s background loop).
   */
  async drainChanges(batchSize = CHANGES_BATCH): Promise<void> {
    while (await this.sequenceStep(batchSize));
  }

  /**
   * Repairs drift between the app's tables and what clients hold (external tables): rows changed, inserted or
   * deleted without the engine noticing (triggers missing or disabled, a restore). Compares every row with
   * its last synced copy in `clientdb_row`, so it reads whole tables: run it from a job, not per request.
   * Returns the number of rows synced per model.
   */
  async reconcile(options: { models?: readonly ModelNames<S>[] } = {}): Promise<Record<string, number>> {
    const result: Record<string, number> = {};
    if (this.tables.kind !== "external") return result;
    const tables = this.tables as ExternalTables;
    await this.drainChanges();
    for (const model of (options.models as readonly string[] | undefined) ?? Object.keys(tables.mapping.models)) {
      let after: { tenantId: string; id: string } | null = null;
      let changedRows = 0;
      for (;;) {
        const page = await this.withTenant("default", (client) => tables.pageWithSnapshots(client, model, after, 1000));
        if (page.length === 0) break;
        const stale = page.filter((record) => !record.snapshot || stableStringify(record.snapshot) !== stableStringify(record.row)).map((record) => ({ model, id: record.id }));
        if (stale.length) await this.withTenant("default", (client) => this.recordChanges(client, "default", stale));
        changedRows += stale.length;
        const last = page[page.length - 1]!;
        after = { tenantId: last.tenantId, id: last.id };
      }
      const deleted = await this.withTenant("default", (client) => tables.deletedIds(client, "default", model));
      if (deleted.length) await this.withTenant("default", (client) => this.recordChanges(client, "default", deleted.map((id) => ({ model, id }))));
      changedRows += deleted.length;
      if (changedRows) result[model] = changedRows;
    }
    return result;
  }

  /** Models whose table has no capture triggers (external tables): writes outside clientdb won't sync or re-route. */
  async uncaptured(): Promise<string[]> {
    return (await this.captureDrift()).missing;
  }

  /**
   * The capture triggers against the schema's models (external tables), `serverOnly` ones included: rules read
   * those, so their writes re-route rows and memberships. `missing` lists the models whose table has none,
   * `unmapped` the tables that have them but no model of the schema (excluded since). Both empty once the output
   * of `npx clientdb-prisma triggers <module>` is applied.
   */
  async captureDrift(q: Queryable = this.pool): Promise<{ missing: string[]; unmapped: string[] }> {
    if (this.tables.kind !== "external") return { missing: [], unmapped: [] };
    const models = (this.tables as ExternalTables).mapping.models;
    const triggers = (await q.query(`SELECT tgrelid::regclass::text AS t, tgname FROM pg_trigger WHERE tgname LIKE 'clientdb\\_capture\\_%' AND NOT tgisinternal`)).rows.map((r) => ({
      table: String(r.t).replace(/^"|"$/g, ""),
      name: String(r.tgname),
    }));
    // Triggers from before TRUNCATE was captured count as missing: re-applying the current ones fixes both.
    const captured = new Set(triggers.filter((trigger) => trigger.name === "clientdb_capture_truncate").map((trigger) => trigger.table));
    const mappedTables = new Set(Object.values(models).map((model) => model.table));
    return {
      missing: Object.keys(models).filter((model) => !captured.has(models[model]!.table)),
      unmapped: [...new Set(triggers.map((trigger) => trigger.table))].filter((table) => !mappedTables.has(table)).sort(),
    };
  }

  /** Applies operations without permission checks (seeding, migrations, server jobs). `tenant` defaults to `"default"`. */
  async systemWrite(operations: readonly Operation[], options: { tenant?: string } = {}): Promise<void> {
    const result = await this.mutate({ session: systemSession(options.tenant ?? DEFAULT_TENANT), clientId: null }, { clientId: "system", clientTransactionId: `system-${Date.now()}`, operations }, true);
    if (!result.ok) throw new Error(`${result.rejection.code}: ${result.rejection.message}`);
  }

  /**
   * Applies `retention`: deletes sync-log entries older than `retention.log`, transaction ids older than
   * `retention.transactions`, and rows archived
   * longer than `retention.archived` (system deletes that sync). `start()` runs it hourly and `clientdb migrate` on
   * every deploy; call it from a cron job on deployments without either.
   */
  async prune(): Promise<PruneResult> {
    await this.pruning;
    this.lastPrune = Date.now();
    const { log, archived } = this.retention;
    const publishedThrough = this.running ? this.lastPublished : null;
    const logEntries = log === null ? 0 : await pruneLog(this as unknown as SyncEngine, log, publishedThrough);
    const transactions = this.retention.transactions === null ? 0 : await pruneTransactions(this as unknown as SyncEngine, this.retention.transactions);
    const purged = archived === null ? { archived: {}, archivedKept: {} } : await purgeArchived(this as unknown as SyncEngine, archived);
    return { logEntries, transactions, ...purged };
  }

  /** Applies pending migrations and re-routes models whose access plan changed (see `migrations.ts`). */
  async migrate() {
    const { runMigrations } = await import("./migrations");
    return this.withDirectConnection(() => runMigrations(this as unknown as SyncEngine, this.options.migrations ?? []));
  }

  /** What `migrate()` and `prune()` would do now, read without writing anything (`clientdb migrate --dry-run`). */
  async migrationPlan() {
    const { planMigrations } = await import("./migrations");
    return planMigrations(this as unknown as SyncEngine, this.options.migrations ?? []);
  }

  /**
   * Rows written outside clientdb and never tracked (external tables only): clients never receive them, and
   * rules can't see a later change to them (`serverOnly` memberships). `migrate()` adopts them; `clientdbHandler`
   * warns about them in development.
   */
  async untracked(q?: Queryable): Promise<{ model: string; rows: number }[]> {
    if (this.tables.kind !== "external") return [];
    if (!q) return this.withTenant("*", (client) => this.untracked(client), "BEGIN READ ONLY");
    const untracked: { model: string; rows: number }[] = [];
    for (const model of Object.keys((this.tables as ExternalTables).mapping.models)) {
      const rows = await this.tables.countUntracked(q, model);
      if (rows > 0) untracked.push({ model, rows });
    }
    return untracked;
  }

  /**
   * Announces a bulk change to `model` (backfills, repairs done in SQL), or to every synced model when
   * called without one: rows get fresh revisions and groups; below the threshold clients receive per-row
   * actions, above it one invalidation per tenant.
   */
  async resync(model?: ModelNames<S> | null, options: { tenant?: string } = {}): Promise<{ rows: number; mode: "rows" | "invalidate" }> {
    if (model == null) {
      let rows = 0;
      let mode: "rows" | "invalidate" = "rows";
      for (const name of Object.keys(this.plan.routes)) {
        const result = await this.resync(name as ModelNames<S>, options);
        rows += result.rows;
        if (result.mode === "invalidate") mode = "invalidate";
      }
      return { rows, mode };
    }
    if (!this.schema.meta[model]) throw new Error(`Unknown model "${model}"`);
    const threshold = this.options.resyncInvalidateThreshold ?? 10_000;
    const counts = await this.withTenant(options.tenant ?? "*", (client) => this.tables.countByTenant(client, model, options.tenant));
    let total = 0;
    let mode: "rows" | "invalidate" = "rows";
    for (const { tenantId, n } of counts) {
      total += n;
      const invalidate = n > threshold;
      if (invalidate) mode = "invalidate";
      let after: { tenantId: string; id: string } | null = null;
      const seenGroups = new Set<string>();
      for (;;) {
        const client = await this.pool.connect();
        try {
          await client.query("BEGIN");
          await client.query(`SELECT set_config('clientdb.tenant', $1, true)`, [this.tenantScope(tenantId)]);
          const page = await this.tables.page(client, model, after, 1000, { tenantId, forUpdate: true });
          if (page.length === 0) {
            if (invalidate) await client.query(`INSERT INTO clientdb_outbox (tenant_id, client_id, client_transaction_id, actions) VALUES ($1, NULL, NULL, $2) ${this.wakeSequencer}`, [tenantId, JSON.stringify([{ kind: "invalidate", model, groups: [...seenGroups] }])]);
            await client.query("COMMIT");
            break;
          }
          const access = new PgAccess(client, this.schema, tenantId, false, this.tables);
          const router = new Router(this.permissions, this.plan, access);
          const actions: LogAction[] = [];
          if (this.syncs(model)) await router.prefetch(model, page.map((record) => record.row));
          const revisions = await access.nextRevisions(page.length);
          const items: MetaItem[] = [];
          for (const [index, record] of page.entries()) {
            const routing = this.syncs(model) ? await router.route(model, record.row) : UNROUTED;
            for (const group of [...routing.groups, ...record.groups]) seenGroups.add(group);
            items.push({ id: record.id, row: record.row, revision: revisions[index]!, ...routing });
            if (!invalidate && this.syncs(model)) actions.push(upsertAction(model, record.id, revisions[index]!, record.row, routing, record.groups));
          }
          await this.tables.setMetaMany(client, tenantId, model, items);
          if (actions.length) await client.query(`INSERT INTO clientdb_outbox (tenant_id, client_id, client_transaction_id, actions) VALUES ($1, NULL, NULL, $2) ${this.wakeSequencer}`, [tenantId, JSON.stringify(actions)]);
          await client.query("COMMIT");
          const last = page[page.length - 1]!;
          after = { tenantId: last.tenantId, id: last.id };
        } catch (error) {
          await client.query("ROLLBACK").catch(() => {});
          throw error;
        } finally {
          client.release();
        }
      }
    }
    this.wake();
    return { rows: total, mode };
  }

  /** Resolves when every committed write has been sequenced and delivered to every connection. */
  async idle(): Promise<void> {
    if (!this.running) {
      // Serverless mode: nothing runs in the background; sequence inline and drain connections.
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
      const pending = await this.pool.query(
        this.tables.kind === "external" ? `SELECT (SELECT count(*) FROM clientdb_outbox) + (SELECT count(*) FROM clientdb_changes) AS n` : `SELECT count(*)::int AS n FROM clientdb_outbox`,
      );
      if (Number(pending.rows[0].n) > 0 || (!this.leader && (await this.pool.query(`SELECT head FROM clientdb_head WHERE id = 1`)).rows[0].head > this.lastPublished)) {
        this.wake();
        await this.passRunning;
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

/** The log action of a changed row or routing; `fieldReaders` only when the row has readers of restricted fields. */
export function upsertAction(model: string, id: string, revision: number, data: RowObject, routing: Routing, oldGroups: readonly string[]): LogAction {
  const readers = Object.keys(routing.fieldReaders).length ? { fieldReaders: routing.fieldReaders } : {};
  return { kind: "row", model, id, revision, type: "upsert", data, groups: routing.groups, ...readers, oldGroups };
}

/** A row object as a wire row: values in schema field order. */
export function rowArray(schema: AnySchema, model: string, row: RowObject): unknown[] {
  return schema.meta[model]!.fieldNames.map((f) => row[f] ?? null);
}

/** Per-recipient projection: the row as the viewer reads it, id-only delete (move-out or real delete), or nothing. */
/**
 * A log range as a viewer of `groups` receives it on catch-up. Only the latest action per row matters (each carries
 * the full row and its groups), so a client never receives superseded states; it keeps the range's first
 * `oldGroups`, so a row that left the viewer's groups mid-range still moves out. Rows come in the order of their
 * latest action, invalidations in the order of their first.
 */
export function compactLog(schema: AnySchema, actions: Iterable<LogAction>, groups: ReadonlySet<string>): SyncAction[] {
  type RowAction = Extract<LogAction, { kind: "row" }>;
  const rows = new Map<string, Map<string, { action: RowAction; oldGroups: RowAction["oldGroups"]; order: number }>>();
  const invalidations = new Map<string, { action: LogAction; order: number }>();
  let order = 0;
  for (const action of actions) {
    order++;
    if (action.kind === "invalidate") {
      const seen = invalidations.get(action.model);
      if (seen) seen.action = action;
      else invalidations.set(action.model, { action, order });
      continue;
    }
    if (action.kind !== "row") continue;
    let byId = rows.get(action.model);
    if (!byId) rows.set(action.model, (byId = new Map()));
    const seen = byId.get(action.id);
    if (seen) {
      seen.action = action;
      seen.order = order;
    } else byId.set(action.id, { action, oldGroups: action.oldGroups, order });
  }
  const projected: { action: SyncAction; order: number }[] = [];
  for (const { action, order } of invalidations.values()) {
    const out = projectFor(schema, action, groups);
    if (out) projected.push({ action: out, order });
  }
  for (const byId of rows.values()) {
    for (const { action, oldGroups, order } of byId.values()) {
      const out = projectFor(schema, action.oldGroups === oldGroups ? action : { ...action, oldGroups }, groups);
      if (out) projected.push({ action: out, order });
    }
  }
  projected.sort((left, right) => left.order - right.order);
  return projected.map((entry) => entry.action);
}

export function projectFor(schema: AnySchema, action: LogAction, groups: ReadonlySet<string>): SyncAction | null {
  if (action.kind === "invalidate") return { type: "invalidate", model: action.model };
  if (action.kind !== "row") return null;
  if (action.type === "upsert" && isVisible(action.groups, groups)) {
    const routing = { groups: action.groups, fieldReaders: action.fieldReaders ?? {} };
    const { row, groups: visible, fieldGroups } = viewerRow(schema.meta[action.model]!, rowArray(schema, action.model, action.data!), routing, groups);
    return { type: "upsert", model: action.model, id: action.id, revision: action.revision, row, groups: visible, ...(fieldGroups ? { fieldGroups } : {}) };
  }
  if (isVisible(action.oldGroups, groups)) {
    return action.type === "upsert" ? { type: "delete", model: action.model, id: action.id, revision: action.revision, moved: true } : { type: "delete", model: action.model, id: action.id, revision: action.revision };
  }
  return null;
}

/** The session system writes run as: no viewer, nothing checked. */
function systemSession(tenant: string): Session {
  return { viewer: null, tenant, claims: [], readOnly: false, load: "schema", forceSync: false };
}

const DEV_ENGINES = Symbol.for("clientdb.devEngines");

function engineSchema<S extends AnySchema>(options: EngineOptions<S>): S {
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
export function createEngine<S extends AnySchema>(options: EngineOptions<S>): SyncEngine<S> {
  const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env ?? {};
  // Only under a dev server (`next dev` sets NODE_ENV=development): never in production or tests.
  if (env.NODE_ENV !== "development" || isPool(options.database)) return new SyncEngine(options);
  const slot = options.database ?? env.DATABASE_URL ?? "";
  const source = (fn: unknown) => (typeof fn === "function" ? fn.toString() : null);
  const version = hashString(
    stableStringify({
      schema: engineSchema(options).hash,
      permissions: options.permissions.fingerprint,
      migrations: (options.migrations ?? []).map((m) => [m.version, m.name, m.sql, source(m.run), m.resync]),
      directUrl: options.directUrl,
      batchSize: options.batchSize,
      rowLevelSecurity: options.rowLevelSecurity,
      bulkInherit: options.bulkInherit,
      resyncInvalidateThreshold: options.resyncInvalidateThreshold,
      cascadeRowLimit: options.cascadeRowLimit,
      bootstrapRowWarning: options.bootstrapRowWarning,
      retention: options.retention,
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
