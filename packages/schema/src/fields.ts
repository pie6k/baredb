import { generateId } from "./id";
import { belongsTo } from "./relations";
export type FieldKind = "id" | "string" | "uuid" | "number" | "boolean" | "timestamp" | "enum" | "json";

export interface FieldConfig {
  readonly kind: FieldKind;
  readonly nullable: boolean;
  readonly hasDefault: boolean;
  readonly defaultValue?: unknown;
  /** Portable default computed at insert time (exported to the schema IR; any client can compute it). */
  readonly defaultKind?: "now" | "uuid";
  readonly values?: readonly string[];
  readonly indexed: boolean;
  /** Set to the current time on every create and update (`.updatedAt()`, Prisma `@updatedAt`). */
  readonly updatedAt?: boolean;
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

  /** Defaults to the current time (epoch ms) on insert. Portable: every client language computes it. */
  defaultNow(this: Field<number, Nullable, HasDefault>): Field<number, Nullable, true> {
    return new Field({ ...this.config, hasDefault: true, defaultValue: undefined, defaultKind: "now" });
  }

  /**
   * Set to the current time (epoch ms) on create and on every update that changes another field: by the client
   * at once (optimistically) and by the server for writes that don't set it. Like Prisma's `@updatedAt`.
   */
  updatedAt(this: Field<number, Nullable, HasDefault>): Field<number, Nullable, true> {
    return new Field({ ...this.config, hasDefault: true, defaultValue: undefined, defaultKind: "now", updatedAt: true });
  }

  /** Defaults to a new UUIDv7 on insert. */
  defaultUuid(this: Field<string, Nullable, HasDefault>): Field<string, Nullable, true> {
    return new Field({ ...this.config, hasDefault: true, defaultValue: undefined, defaultKind: "uuid" });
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

const defaultEnvironment = { now: () => Date.now(), newId: () => generateId() };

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
  /**
   * A to-one relation, declared on the model that holds the key, under the relation's name. The target is
   * named by its key in `createSchema`: `author: t.belongsTo("user", { inverse: "todos" })` adds the key column
   * `authorId`, `todo.author` and `user.todos`.
   */
  belongsTo,
};

export function resolveDefault(config: FieldConfig, environment: { now(): number; newId(): string } = defaultEnvironment): unknown {
  if (config.defaultKind === "now") return environment.now();
  if (config.defaultKind === "uuid") return environment.newId();
  const value = config.defaultValue;
  return typeof value === "function" ? (value as () => unknown)() : value;
}
