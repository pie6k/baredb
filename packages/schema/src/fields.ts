import { generateId } from "./id";
import { belongsTo } from "./relations";
export type FieldKind = "id" | "string" | "uuid" | "number" | "boolean" | "timestamp" | "enum" | "json" | "decimal";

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
  /** Identifies one row (`.unique()`): a unique index, and a load key of a lazy model. */
  readonly unique?: boolean;
  /** Filled in by the database (`.generated()`): clients never send it. */
  readonly generated?: boolean;
  /** Generated uuids are `<prefix>_<UUIDv7>` (`t.uuid({ prefix })`). */
  readonly prefix?: string;
  /** Delivered only to viewers its field read rule allows (`.restricted()`); others get the row without it. */
  readonly restricted?: boolean;
}

/**
 * Field definitions carry their value type and flags in phantom type parameters so models, rows,
 * inserts and permission proxies can all be inferred from a single schema value.
 */
export class Field<T, Nullable extends boolean = false, HasDefault extends boolean = false, Generated extends boolean = false, Restricted extends boolean = false, Unique extends boolean = false> {
  declare readonly __type: T;
  declare readonly __nullable: Nullable;
  declare readonly __hasDefault: HasDefault;
  declare readonly __generated: Generated;
  declare readonly __restricted: Restricted;
  declare readonly __unique: Unique;

  constructor(readonly config: FieldConfig) {}

  nullable(): Field<T, true, HasDefault, Generated, Restricted, Unique> {
    return new Field({ ...this.config, nullable: true });
  }

  default(value: Generated extends true ? never : T | (() => T)): Field<T, Nullable, true, false, Restricted, Unique> {
    return new Field({ ...this.config, hasDefault: true, defaultValue: value });
  }

  /** Defaults to the current time (epoch ms) on insert. Portable: every client language computes it. */
  defaultNow(this: Field<number, Nullable, HasDefault, false, Restricted, Unique>): Field<number, Nullable, true, false, Restricted, Unique> {
    return new Field({ ...this.config, hasDefault: true, defaultValue: undefined, defaultKind: "now" });
  }

  /**
   * Set to the current time (epoch ms) on create and on every update that changes another field: by the client
   * at once (optimistically) and by the server for writes that don't set it. Like Prisma's `@updatedAt`.
   */
  updatedAt(this: Field<number, Nullable, HasDefault, false, Restricted, Unique>): Field<number, Nullable, true, false, Restricted, Unique> {
    return new Field({ ...this.config, hasDefault: true, defaultValue: undefined, defaultKind: "now", updatedAt: true });
  }

  /** Defaults to a new UUIDv7 on insert (with the field's prefix, if any). */
  defaultUuid(this: Field<string, Nullable, HasDefault, false, Restricted, Unique>): Field<string, Nullable, true, false, Restricted, Unique> {
    return new Field({ ...this.config, hasDefault: true, defaultValue: undefined, defaultKind: "uuid" });
  }

  indexed(): Field<T, Nullable, HasDefault, Generated, Restricted, Unique> {
    return new Field({ ...this.config, indexed: true });
  }

  /** The field identifies one row: a unique index on engine tables, and a lazy read by it (`where({ email })`) loads that row. */
  unique(): Field<T, Nullable, HasDefault, Generated, Restricted, true> {
    return new Field({ ...this.config, unique: true });
  }

  /**
   * The database fills it in (an identity column, a default, a trigger): clients read it but never send it, and it
   * is null on a device until the server confirms the insert. On engine-owned tables only numbers can be generated.
   */
  generated(this: Field<T, Nullable, false, false, Restricted, Unique>): Field<T, Nullable, false, true, Restricted, Unique> {
    return new Field({ ...this.config, generated: true });
  }

  /**
   * Only viewers its field read rule allows receive it: `read: { when, fields: { key: (row, $) => … } }`. Other
   * viewers get the row without it (`undefined` on clients), can't filter or order server queries by it, and
   * can't change it. Not on `id`.
   */
  restricted(): Field<T, Nullable, HasDefault, Generated, true, Unique> {
    return new Field({ ...this.config, restricted: true });
  }

  /**
   * This field is the model's id, generated on the device that creates the row: `id: t.uuid().id()`, or
   * `id: t.uuid({ prefix: "pay" }).id()` for ids such as `pay_01932c…`. Only on the field named `id`.
   */
  id(this: Field<string, false, false, false>): IdField {
    return new Field<string, false, true>({ ...this.config, kind: "id", hasDefault: true }) as IdField;
  }
}

/** A field declared with `.id()`. */
export type IdField = Field<string, false, true> & { readonly __id: true };

export type AnyField = Field<any, boolean, boolean, boolean, boolean, boolean>;

/** A field's value on rows; generated values are null until the database has filled them in. */
export type FieldValue<F> = F extends Field<infer T, infer N, any, infer G, any, any> ? (N extends true ? T | null : G extends true ? T | null : T) : never;

export type FieldIsOptionalOnInsert<F> = F extends Field<any, infer N, infer D, any, any, any>
  ? N extends true
    ? true
    : D extends true
      ? true
      : false
  : false;

export type FieldIsGenerated<F> = F extends Field<any, any, any, infer G, any, any> ? G : false;

export type FieldIsRestricted<F> = F extends Field<any, any, any, any, infer R, any> ? R : false;
/** Whether the field identifies one row on its own (`.unique()`). */
export type FieldIsUnique<F> = F extends Field<any, any, any, any, any, infer U> ? U : false;

const defaultEnvironment = { now: () => Date.now(), newId: () => generateId() };

function field<T>(kind: FieldKind, extra: Partial<FieldConfig> = {}): Field<T> {
  return new Field<T>({ kind, nullable: false, hasDefault: false, indexed: false, ...extra });
}

/** The implicit id of a model that declares none: a UUIDv7 generated on the device that creates the row. */
export function implicitId(): IdField {
  return new Field<string, false, true>({ kind: "id", nullable: false, hasDefault: true, indexed: false }) as IdField;
}

const PREFIX = /^[A-Za-z][A-Za-z0-9]*$/;

export const t = {
  string: () => field<string>("string"),
  /** Foreign keys and other uuid-valued columns. With `prefix`, generated values are `<prefix>_<UUIDv7>`. */
  uuid: (options?: { readonly prefix?: string }) => {
    const prefix = options?.prefix;
    if (prefix !== undefined && !PREFIX.test(prefix)) throw new Error(`t.uuid(): prefix "${prefix}" must be letters and digits, starting with a letter`);
    return field<string>("uuid", prefix === undefined ? {} : { prefix });
  },
  number: () => field<number>("number"),
  boolean: () => field<boolean>("boolean"),
  /** Milliseconds since epoch. Stored as numbers to keep rows compact and cheap to clone. */
  timestamp: () => field<number>("timestamp"),
  enum: <const V extends readonly [string, ...string[]]>(values: V) => field<V[number]>("enum", { values }),
  json: <T>() => field<T>("json"),
  /** An exact decimal (Prisma `Decimal`, Postgres `numeric`), sent and typed as a string such as `"49.00"`. */
  decimal: () => field<string>("decimal"),
  /**
   * A to-one relation, declared on the model that holds the key, under the relation's name. The target is
   * named by its key in `createSchema`: `author: t.belongsTo("user", { inverse: "todos" })` adds the key column
   * `authorId`, `todo.author` and `user.todos`.
   */
  belongsTo,
};

export function resolveDefault(config: FieldConfig, environment: { now(): number; newId(): string } = defaultEnvironment): unknown {
  if (config.defaultKind === "now") return environment.now();
  if (config.defaultKind === "uuid") return newUuid(config, environment);
  const value = config.defaultValue;
  return typeof value === "function" ? (value as () => unknown)() : value;
}

/** A generated uuid for the field: a UUIDv7, after `<prefix>_` when the field has a prefix. */
export function newUuid(config: FieldConfig, environment: { newId(): string } = defaultEnvironment): string {
  const id = environment.newId();
  return config.prefix === undefined ? id : `${config.prefix}_${id}`;
}
