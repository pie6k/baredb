/** What a claim holds: yes or no, one string, several strings, the id of one row of a model, or ids of several. */
export type ClaimKind = "boolean" | "string" | "strings" | "id" | "ids";

/**
 * A value the session callback sets on each session, declared in the schema (`createSchema(models, { claims })`).
 * Rules read it as `$.claims.<name>`, and clients as `db.$session.claims.<name>`.
 */
export interface ClaimType<Kind extends ClaimKind = ClaimKind, Model extends string | null = string | null> {
  readonly kind: Kind;
  /** The model whose ids the claim holds (`claim.idOf("team")`), or null. */
  readonly model: Model;
}

export type AnyClaimType = ClaimType<ClaimKind, string | null>;

/** The claims of a schema, by name. */
export type ClaimTypes = Readonly<Record<string, AnyClaimType>>;

/**
 * Claim declarations for the schema's `claims` option:
 *
 * ```ts
 * createSchema({ user, team, tag }, {
 *   claims: { staff: claim.boolean(), currentTeam: claim.idOf("team") },
 * });
 * ```
 */
export const claim = {
  /** Yes or no: a condition in rules (`$.claims.staff`). */
  boolean: (): ClaimType<"boolean", null> => ({ kind: "boolean", model: null }),
  /** One string, or none. */
  string: (): ClaimType<"string", null> => ({ kind: "string", model: null }),
  /** Any number of strings. */
  strings: (): ClaimType<"strings", null> => ({ kind: "strings", model: null }),
  /** The id of one row of `model`, or none: `currentTeam: claim.idOf("team")`. Rules compare it with that model's ids. */
  idOf: <const Model extends string>(model: Model): ClaimType<"id", Model> => ({ kind: "id", model }),
  /** Ids of any number of rows of `model`. */
  idsOf: <const Model extends string>(model: Model): ClaimType<"ids", Model> => ({ kind: "ids", model }),
} as const;

/** A claim's value in a verified session: `false`, `null` or `[]` when the session callback didn't set it. */
export type ClaimValue<C extends AnyClaimType> = ValueOfKind<C["kind"]>;

type ValueOfKind<K extends ClaimKind> = K extends "boolean" ? boolean : K extends "string" | "id" ? string | null : readonly string[];

/** What the session callback may set for a claim. Leaving it out is the same as `false`, `null` or `[]`. */
export type ClaimInput<C extends AnyClaimType> = ClaimValue<C> | undefined;

/** Every claim of a schema's `claims`, as a verified session holds them. */
export type ClaimValues<C extends ClaimTypes> = { readonly [K in keyof C]: ClaimValue<C[K]> };

/** The claims a session callback sets, each optional. */
export type ClaimInputs<C extends ClaimTypes> = { readonly [K in keyof C]?: ClaimInput<C[K]> };

const NAME = /^[A-Za-z][A-Za-z0-9_]*$/;
const KINDS: readonly ClaimKind[] = ["boolean", "string", "strings", "id", "ids"];

/** Checks the schema's `claims` option against its models; returns it frozen. */
export function checkedClaims(claims: unknown, models: Readonly<Record<string, unknown>>, caller: string): ClaimTypes {
  if (claims === undefined) return Object.freeze({});
  if (typeof claims !== "object" || claims === null || Array.isArray(claims)) {
    throw new Error(`${caller}: claims maps each claim's name to its type: claims: { staff: claim.boolean(), currentTeam: claim.idOf("team") }`);
  }
  const out: Record<string, AnyClaimType> = {};
  for (const [name, type] of Object.entries(claims as Record<string, unknown>)) {
    if (!NAME.test(name)) throw new Error(`${caller}: claim name "${name}" must start with a letter and hold only letters, digits and "_"`);
    const declared = type as Partial<AnyClaimType> | null;
    if (typeof declared !== "object" || declared === null || !KINDS.includes(declared.kind as ClaimKind)) {
      throw new Error(`${caller}: claims.${name} must be claim.boolean(), claim.string(), claim.strings(), claim.idOf(model) or claim.idsOf(model)`);
    }
    if ((declared.kind === "id" || declared.kind === "ids") && (typeof declared.model !== "string" || !Object.hasOwn(models, declared.model))) {
      throw new Error(`${caller}: claims.${name} holds ids of "${String(declared.model)}", which is not a model of this schema`);
    }
    out[name] = Object.freeze({ kind: declared.kind as ClaimKind, model: declared.kind === "id" || declared.kind === "ids" ? (declared.model as string) : null });
  }
  return Object.freeze(out);
}
