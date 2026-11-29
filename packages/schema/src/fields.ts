export type FieldKind = "id" | "string" | "uuid" | "number" | "boolean" | "timestamp" | "enum" | "json";

export interface FieldConfig {
  readonly kind: FieldKind;
  readonly nullable: boolean;
  readonly hasDefault: boolean;
  readonly defaultValue?: unknown;
  readonly values?: readonly string[];
  readonly indexed: boolean;
}

/**
 * Field definitions carry their value type and flags in phantom type parameters so models, rows,
 * inserts and permission proxies can all be inferred from a single schema value.
 */
export class Field<T, Nullable extends boolean = false, HasDefault extends boolean = false> {
  declare readonly __type: T;
  declare readonly __nullable: Nullable;
  declare readonly __hasDefault: HasDefault;

  constructor(readonly config: FieldConfig) {}

  nullable(): Field<T, true, HasDefault> {
    return new Field({ ...this.config, nullable: true });
  }

  default(value: T | (() => T)): Field<T, Nullable, true> {
    return new Field({ ...this.config, hasDefault: true, defaultValue: value });
  }

  indexed(): Field<T, Nullable, HasDefault> {
    return new Field({ ...this.config, indexed: true });
  }
}

export type AnyField = Field<any, boolean, boolean>;

export type FieldValue<F> = F extends Field<infer T, infer N, any> ? (N extends true ? T | null : T) : never;
export type FieldIsOptionalOnInsert<F> = F extends Field<any, infer N, infer D>
  ? N extends true
    ? true
    : D extends true
      ? true
      : false
  : false;

function field<T>(kind: FieldKind, extra: Partial<FieldConfig> = {}): Field<T> {
  return new Field<T>({ kind, nullable: false, hasDefault: false, indexed: false, ...extra });
}

export const t = {
  /** Primary key. Generated client-side (UUIDv7) when omitted on insert. */
  id: () => field<string>("id", { hasDefault: true }) as unknown as Field<string, false, true>,
  string: () => field<string>("string"),
  /** Foreign keys and other uuid-valued columns. */
  uuid: () => field<string>("uuid"),
  number: () => field<number>("number"),
  boolean: () => field<boolean>("boolean"),
  /** Milliseconds since epoch. Stored as numbers to keep rows compact and cheap to clone. */
  timestamp: () => field<number>("timestamp"),
  enum: <const V extends readonly [string, ...string[]]>(values: V) => field<V[number]>("enum", { values }),
  json: <T>() => field<T>("json"),
};

export function resolveDefault(config: FieldConfig): unknown {
  const value = config.defaultValue;
  return typeof value === "function" ? (value as () => unknown)() : value;
}
