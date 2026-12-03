import type { AnySchema, ClientModelNames, ClientRow, ForwardRelations, Insert, InverseRelations, ModelNames, Row, Update } from "@clientdb/schema";
import type { TransactionRejection } from "./protocol";

/**
 * Register custom model classes once so relations return them everywhere:
 *
 * ```ts
 * declare module "@clientdb/client" {
 *   interface Register { schema: typeof s; models: { issue: Issue; team: Team } }
 * }
 * ```
 */
// eslint-disable-next-line @typescript-eslint/no-empty-interface
export interface Register {}

type RegisteredSchema = Register extends { schema: infer S } ? S : never;
type RegisteredModels = Register extends { models: infer M } ? M : {};

type InstanceOf<C> = C extends new () => infer I ? I : never;
/** Model names whose class differs between `Register["models"]` and the `models` option of `createDatabaseClient`. */
type RegisterMismatch<S, M> = [S] extends [RegisteredSchema]
  ? {
      [N in keyof RegisteredModels | keyof M]: N extends keyof M
        ? N extends keyof RegisteredModels
          ? [InstanceOf<M[N]>] extends [RegisteredModels[N]]
            ? [RegisteredModels[N]] extends [InstanceOf<M[N]>]
              ? never
              : N
            : N
          : N
        : N;
    }[keyof RegisteredModels | keyof M]
  : never;
/**
 * A type error naming the models whose classes differ between `Register` and the `models` option: relations
 * return `Register`'s classes, `db.<model>` the option's, so both must list the same ones.
 */
export type RegisterCheck<S, M> = [RegisterMismatch<S, M>] extends [never] ? unknown : { readonly "list the same classes in Register and in models": RegisterMismatch<S, M> };

/**
 * Every model's entity type, keyed by the model's name in PascalCase: its fields (restricted ones `T | undefined`),
 * relations and methods, or the class registered for it in `Register`.
 *
 * ```ts
 * type DB = EntitiesOf<Schema>;
 * function assignSeat(license: DB["License"], member: DB["TeamMember"]) { … }
 * ```
 */
export type EntitiesOf<S extends AnySchema> = { readonly [N in ClientModelNames<S> & string as Capitalize<N>]: EntityOf<S, N> };

export type EntityOf<S extends AnySchema, N extends string> = [S] extends [RegisteredSchema]
  ? N extends keyof RegisteredModels
    ? RegisteredModels[N]
    : BaseEntity<S, N & ModelNames<S>>
  : BaseEntity<S, N & ModelNames<S>>;

/** Relations to or from `serverOnly` models are left out: those rows never reach the client. */
export type ForwardProps<S extends AnySchema, N extends string> = {
  readonly [K in keyof ForwardRelations<S, N> as ForwardRelations<S, N>[K] extends { target: ClientModelNames<S> } ? K : never]: ForwardRelations<S, N>[K] extends { target: infer T extends string; nullable: infer Null }
    ? Null extends true
      ? EntityOf<S, T> | null
      : EntityOf<S, T>
    : never;
};

export type InverseProps<S extends AnySchema, N extends string> = {
  readonly [K in keyof InverseRelations<S, N> as InverseRelations<S, N>[K] extends { source: ClientModelNames<S> } ? K : never]: InverseRelations<S, N>[K] extends { source: infer T extends string }
    ? Collection<EntityOf<S, T>>
    : never;
};

export interface DeleteResult {
  readonly handle: TransactionHandle;
  readonly undoable: boolean;
  readonly unloadedDescendants: number;
}

export interface EntityMethods<S extends AnySchema, N extends ModelNames<S>> {
  readonly $model: N;
  /** True while the entity has unsaved field changes. */
  readonly isDirty: boolean;
  /** Fields with unsaved changes; `updatedAt` fields are stamped automatically and not listed. */
  readonly dirtyFields: readonly (keyof Row<S, N>)[];
  /** True when archived directly or through an owning ancestor. */
  readonly isArchived: boolean;
  readonly isDeleted: boolean;
  set(data: Update<S, N>): this;
  save(): TransactionHandle | null;
  revert(): void;
  update(data: Update<S, N>): TransactionHandle;
  archive(): TransactionHandle;
  unarchive(): TransactionHandle;
  /**
   * Hard delete, applied at once and sent in the background; rows that reference it with `onDelete: "cascade"` go
   * with it. `undoable` is false when such descendants of lazy models weren't on the device, so undo can't restore them.
   */
  delete(): DeleteResult;
  /**
   * `ensureUndoable: true` first fetches the cascading descendants that aren't on the device (one request), then
   * deletes, so undo restores the whole subtree. The row disappears once they arrived.
   */
  delete(options: { readonly ensureUndoable: true }): Promise<DeleteResult>;
  delete(options?: { readonly ensureUndoable?: false }): DeleteResult;
  /** Loads all cascading descendants of lazy models (makes a following `delete()` undoable). */
  loadSubtree(): Promise<void>;
  /**
   * Asks the server to repair this row and its eager-relation children from the database, for when a backend
   * changed them without clientdb noticing: every device that can see them receives the fix. Resolves once the
   * repaired rows are on this device. Needs `forceSync: true` on the server's session (`NotAllowedError` otherwise).
   */
  forceSync(): Promise<ForceSyncOutcome>;
  toJSON(): ClientRow<S, N>;
}

export type BaseEntity<S extends AnySchema, N extends ModelNames<S>> = ClientRow<S, N> &
  ForwardProps<S, N> &
  InverseProps<S, N> &
  EntityMethods<S, N>;

export type SortKey<E> = { [K in keyof E]: E[K] extends string | number | boolean | null ? K : never }[keyof E];

export interface RangeFilter<V> {
  readonly gt?: V;
  readonly gte?: V;
  readonly lt?: V;
  readonly lte?: V;
}

/** Text operators; `mode: "insensitive"` compares lowercased text. */
export interface TextFilter {
  readonly contains?: string;
  readonly startsWith?: string;
  readonly endsWith?: string;
  readonly mode?: "insensitive";
}

/** A condition on one field: a value (`is`), a list (`in`), or operators: ranges on numbers and text, text operators on text. */
export type FieldFilter<V> =
  | V
  | readonly V[]
  | ([Exclude<V, null>] extends [boolean] ? never : [Exclude<V, null>] extends [string] ? RangeFilter<Exclude<V, null>> & TextFilter : RangeFilter<Exclude<V, null>>);

/** Conditions on fields, all of which must hold: `{ status: "open", amount: { gte: 10 }, email: { endsWith: "@acme.com" } }`. */
export type FieldConditions<E> = { readonly [K in SortKey<E>]?: FieldFilter<E[K]> };

/**
 * Field conditions, all of which must hold, and `or`: alternatives of which at least one must hold
 * (`{ plan: "pro", or: [{ email: { contains: text } }, { name: { contains: text } }] }`).
 */
export type Where<E> = FieldConditions<E> & { readonly or?: readonly FieldConditions<E>[] };

/** Field conditions (incremental), or a predicate (re-run on every change). */
export type Filter<E> = Where<E> | ((entity: E) => boolean);

export type CollectionStatus = "complete" | "loading" | "partial";

/** `db.user.query({ where, orderBy, limit })`. */
export interface QueryOptions<E> {
  readonly where?: Where<E>;
  /** Ties, and queries without `orderBy`, are ordered by id. */
  readonly orderBy?: readonly [field: SortKey<E>, direction: "asc" | "desc"];
  /** Rows per page; at most the model's `query.maxLimit` on the server. */
  readonly limit: number;
}

/**
 * A query the server answers: the rows on the device that match, merged with the server's answer (its rows become
 * ordinary rows on the device), in order and cut to the pages loaded. Reading it asks the server.
 */
export interface ServerQuery<E> {
  readonly all: readonly E[];
  readonly first: E | null;
  readonly last: E | null;
  readonly count: number;
  readonly isEmpty: boolean;
  /**
   * `"loading"`: the server hasn't answered and nothing on the device matches yet. `"partial"`: the server hasn't
   * answered (or failed); matching rows on the device are shown. `"complete"`: the server answered; the result stays
   * live with local changes, and rows that only start matching on the server appear on `refresh()`.
   */
  readonly status: CollectionStatus;
  /** `status === "loading"`. */
  readonly isLoading: boolean;
  /** The server has more matching rows than the pages loaded. */
  readonly hasMore: boolean;
  /** Loads the next page; resolves when it is on the device. */
  loadMore(): Promise<void>;
  /** Asks the server again for the pages loaded; the result stays as it is until the answer arrives. */
  refresh(): Promise<void>;
  /** Asks the server without reading the result; resolves once it answered. */
  preload(): Promise<void>;
  [Symbol.iterator](): Iterator<E>;
}

export interface Collection<E> {
  readonly all: readonly E[];
  readonly first: E | null;
  readonly last: E | null;
  readonly count: number;
  readonly isEmpty: boolean;
  /**
   * `"partial"` when not every row is on the device yet (lazy models), `"loading"` while it is
   * being fetched (reading the collection starts that), `"complete"` otherwise.
   */
  readonly status: CollectionStatus;
  /** `status === "loading"`. */
  readonly isLoading: boolean;
  /** The member with this id, or `undefined` when it isn't in this collection. */
  get(id: string): E | undefined;
  where(filter: Filter<E>): Collection<E>;
  orderBy(key: SortKey<E> | ((entity: E) => string | number | null), direction?: "asc" | "desc"): Collection<E>;
  limit(count: number): Collection<E>;
  includeArchived(): Collection<E>;
  /** Fetches the rows not on the device yet, without reading the collection; resolves when they arrived. */
  preload(): Promise<void>;
  [Symbol.iterator](): Iterator<E>;
}

export interface TransactionHandle {
  readonly id: string;
  readonly sent: Promise<void>;
  readonly confirmed: Promise<void>;
  readonly status: "pending" | "sent" | "confirmed" | "rejected";
  readonly rejection: TransactionRejection | null;
}

/** What `forceSync` found. */
export interface ForceSyncOutcome {
  /** Rows the server found out of date and repaired: the requested ones and their eager-relation children, as this viewer reads them. */
  readonly repaired: readonly { readonly model: string; readonly id: string }[];
  /** Requested ids that don't exist or this viewer can't read (the server answers both alike). */
  readonly missing: readonly string[];
}

export interface UndoResult {
  readonly handle: TransactionHandle;
  /** Fields that changed since (by someone else) and were therefore left alone. */
  readonly skipped: readonly { readonly model: string; readonly id: string; readonly field: string }[];
}

export interface ModelAccessor<E, I, _N extends string = string> extends Collection<E> {
  /** The row with this id, archived rows included (other members of `db.issue` hide them). */
  get(id: string): E | undefined;
  create(data: I): E;
  /** Archived rows only. */
  readonly archived: Collection<E>;
  /** Asks the server for the rows matching `where` (the model's `query` rules say which fields and operators). */
  query(options: QueryOptions<E>): ServerQuery<E>;
  /** `forceSync()` for up to 100 rows of this model by id, whether they are on the device or not. */
  forceSync(ids: readonly string[]): Promise<ForceSyncOutcome>;
}

/** Entity members that write. */
type EntityWriteMember = "set" | "save" | "revert" | "update" | "archive" | "unarchive" | "delete";

type ReadOnlyValue<V> = V extends Collection<infer E> ? Collection<ReadOnlyEntity<E>> : V extends { readonly $model: string } ? ReadOnlyEntity<V> : V;

/** An entity of a read-only client: its fields and relations, without the members that write. */
export type ReadOnlyEntity<E> = E extends { readonly $model: string } ? { readonly [K in keyof E as K extends EntityWriteMember ? never : K]: ReadOnlyValue<E[K]> } : E;

/** `db.<model>` of a read-only client: no `create`. */
export interface ReadOnlyModelAccessor<E> extends Collection<E> {
  /** The row with this id, archived rows included (other members of `db.issue` hide them). */
  get(id: string): E | undefined;
  /** Archived rows only. */
  readonly archived: Collection<E>;
  /** Asks the server for the rows matching `where` (the model's `query` rules say which fields and operators). */
  query(options: QueryOptions<E>): ServerQuery<E>;
  /** `forceSync()` for up to 100 rows of this model by id, whether they are on the device or not. */
  forceSync(ids: readonly string[]): Promise<ForceSyncOutcome>;
}

export type AnyModelClass = abstract new () => object;

export type ModelsOption<S extends AnySchema> = { [N in ClientModelNames<S>]?: new () => EntityOf<S, N> | BaseEntity<S, N> };

type EntityFor<S extends AnySchema, M, N extends ModelNames<S>> = N extends keyof M
  ? M[N] extends new () => infer I
    ? I
    : EntityOf<S, N>
  : EntityOf<S, N>;

export type ModelAccessors<S extends AnySchema, M> = {
  readonly [N in ClientModelNames<S>]: ModelAccessor<EntityFor<S, M, N>, Insert<S, N>, N>;
};

export type ReadOnlyModelAccessors<S extends AnySchema, M> = {
  readonly [N in ClientModelNames<S>]: ReadOnlyModelAccessor<ReadOnlyEntity<EntityFor<S, M, N>>>;
};

export type { ClientRow, Insert, Update, Row };
