/**
 * Where a schema's rows live on the server when not in engine-owned tables. `fromPrisma` attaches the
 * mapping onto Prisma's tables here, so the engine finds it without another argument.
 * A symbol key keeps it out of the schema hash, JSON and the exported IR.
 */
export const STORAGE: unique symbol = Symbol.for("clientdb.storage") as never;

export interface ExternalStorage {
  readonly kind: "external";
  readonly models: Readonly<Record<string, ExternalModelStorage>>;
  /** Sequence issuing row revisions. */
  readonly revSequence: string;
}

export interface ExternalModelStorage {
  readonly table: string;
  readonly columns: Readonly<Record<string, { readonly column: string; readonly sqlType: string; readonly conversion: "plain" | "timestamp" | "bigint" | "json" | "decimal" }>>;
  readonly key: readonly string[];
  readonly updatedAt: readonly string[];
  /** Columns left out of the schema (omitted) that are required and have no database default: rows can't be inserted. */
  readonly requiredOmitted?: readonly string[];
}

export function storageOf(schema: object): ExternalStorage | undefined {
  return (schema as { [STORAGE]?: ExternalStorage })[STORAGE];
}

export function withStorage<S extends object>(schema: S, storage: ExternalStorage): S {
  Object.defineProperty(schema, STORAGE, { value: storage, enumerable: false });
  return schema;
}
