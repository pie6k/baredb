import type { SessionClaims } from "@clientdb/core";
import type { AnySchema, ModelNames, Row } from "@clientdb/schema";
import type { Session } from "./auth";
import type { RowObject } from "./permissions/interpret";
import type { Queryable } from "./pg/tables";

/** Runs SQL inside the transaction a client's change is written in: `{ rows, rowCount }` for each statement, as `pg` answers. */
export type SqlExecutor = Queryable;

/**
 * Opens the transaction a client's change is written in (`createEngine({ transaction })`): it calls `work` with an
 * executor for the engine's statements and the app's own handle on the same transaction (`T`, such as Prisma's
 * transaction client), commits when `work` resolves and rolls back when it rejects. Errors keep the database's
 * SQLSTATE in `code`, so the engine retries serialization failures and words constraint violations.
 */
export type TransactionRunner<T> = (work: (sql: SqlExecutor, transaction: T) => Promise<unknown>) => Promise<unknown>;

/** What a client transaction did to one row: rows as the engine stores them (`before` null on create, `after` null on delete). */
export interface Write<S extends AnySchema, N extends ModelNames<S>> {
  readonly model: N;
  readonly id: string;
  readonly operation: "create" | "update" | "delete" | "archive" | "unarchive";
  readonly before: Row<S, N> | null;
  readonly after: Row<S, N> | null;
}

/** A write of any model: narrow it with `write.model`. */
export type AnyWrite<S extends AnySchema> = { [N in ModelNames<S>]: Write<S, N> }[ModelNames<S>];

/**
 * Every row a client transaction wrote, in order, cascades included (a cascaded delete is a `delete`, a foreign key
 * set to null an `update`). Writes `beforeCommit` itself makes aren't in it; the capture triggers sync them.
 */
export interface Writes<S extends AnySchema> extends Iterable<AnyWrite<S>> {
  readonly size: number;
  /** The writes of one model, typed by it. */
  of<N extends ModelNames<S>>(model: N): readonly Write<S, N>[];
}

/** `beforeCommit`'s second argument. */
export interface CommitHelpers<T> {
  /** The verified viewer: their id and the session's claims. */
  readonly viewer: { readonly id: string | null; readonly claims: SessionClaims };
  readonly session: Session;
  /** The client and the id of its transaction (unique per client). */
  readonly clientId: string;
  readonly transactionId: string;
  /** The app's handle on the transaction: Prisma's transaction client with `prismaTransaction`, the `pg` client otherwise. */
  readonly transaction: T;
  /** Runs SQL in the same transaction. */
  readonly sql: SqlExecutor;
  /**
   * Runs `work` once the transaction committed (never for one that rolled back), before the client hears back.
   * A failure is logged and never undoes the commit.
   */
  afterCommit(work: () => void | Promise<void>): void;
}

export interface WriteRecord {
  readonly model: string;
  readonly id: string;
  readonly operation: Write<AnySchema, string>["operation"];
  readonly before: RowObject | null;
  readonly after: RowObject | null;
}

export class WriteList<S extends AnySchema> implements Writes<S> {
  constructor(private readonly records: readonly WriteRecord[]) {}
  get size() {
    return this.records.length;
  }
  of<N extends ModelNames<S>>(model: N): readonly Write<S, N>[] {
    return this.records.filter((record) => record.model === model) as unknown as Write<S, N>[];
  }
  [Symbol.iterator](): Iterator<AnyWrite<S>> {
    return (this.records as unknown as AnyWrite<S>[])[Symbol.iterator]();
  }
}
