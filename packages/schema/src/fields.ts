import { generateId } from "./id";
export type FieldKind = "id" | "string" | "uuid" | "number" | "boolean" | "timestamp" | "enum" | "json";

export interface FieldConfig {
  readonly kind: FieldKind;
  readonly nullable: boolean;
  readonly hasDefault: boolean;
  readonly defaultValue?: unknown;
  /** Portable default computed at insert time (exported to the schema IR; any client can compute it). */
  readonly defaultKind?: "now" | "uuid" | "viewer";
  readonly values?: readonly string[];
  readonly indexed: boolean;
}

/**
 * Field definitions carry their value type and flags in phantom type parameters so models, rows,
 * inserts and permission proxies can all be inferred from a single schema value.
 */
export class Field<T, Nullable extends boolean = false, HasDefault extends boolean = false, Viewer extends boolean = false> {
  declare readonly __type: T;
  declare readonly __nullable: Nullable;
  declare readonly __hasDefault: HasDefault;
  declare readonly __viewer: Viewer;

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

  /** Defaults to a new UUIDv7 on insert. */
  defaultUuid(this: Field<string, Nullable, HasDefault>): Field<string, Nullable, true> {
    return new Field({ ...this.config, hasDefault: true, defaultValue: undefined, defaultKind: "uuid" });
  }

  /**
   * Holds the signed-in viewer's id, set by clientdb rather than by the app: it is left out of `create`
   * input, the client fills it optimistically from the session's viewer and the server from the verified
   * one. Pair it with `enforce: { authorId: $.viewer.id }` in the rules.
   */
  viewer(this: Field<string, Nullable, HasDefault>): Field<string, Nullable, true, true> {
    return new Field({ ...this.config, hasDefault: true, defaultValue: undefined, defaultKind: "viewer" });
  }

  indexed(): Field<T, Nullable, HasDefault> {
    return new Field({ ...this.config, indexed: true });
  }
}

export type AnyField = Field<any, boolean, boolean, boolean>;

export type FieldValue<F> = F extends Field<infer T, infer N, any, any> ? (N extends true ? T | null : T) : never;
/** Fields set from the signed-in viewer (`.viewer()`): not part of `create` input. */
export type FieldIsViewer<F> = F extends Field<any, any, any, infer V> ? V : false;

export type FieldIsOptionalOnInsert<F> = F extends Field<any, infer N, infer D, any>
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
};

export function resolveDefault(config: FieldConfig, environment: { now(): number; newId(): string; viewer?(): string | null } = defaultEnvironment): unknown {
  if (config.defaultKind === "now") return environment.now();
  if (config.defaultKind === "viewer") return environment.viewer?.() ?? null;
  if (config.defaultKind === "uuid") return environment.newId();
  const value = config.defaultValue;
  return typeof value === "function" ? (value as () => unknown)() : value;
}
