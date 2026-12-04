/** What a claim holds: yes or no, one string, or one UUID. */
export type ClaimKind = "boolean" | "string" | "uuid";

/** A claim's value in a session: `false` or `null` when the session callback didn't set it. */
export type ClaimValue<Kind extends ClaimKind> = Kind extends "boolean" ? boolean : string | null;

const CLAIM = Symbol.for("clientdb.claim");
const CLAIM_SETTING = Symbol.for("clientdb.claimSetting");

/** A claim's value for one session: `currentTeamClaim(teamId)` in the session callback's `claims`. */
export interface ClaimSetting {
  readonly [CLAIM_SETTING]: true;
  readonly name: string;
  readonly kind: ClaimKind;
  readonly value: unknown;
}

/**
 * A value the session callback sets on each session (`claims: [currentTeamClaim(teamId)]`), which rules test or
 * compare with (`$.claim(currentTeamClaim)`) and clients read (`db.$session.claim(currentTeamClaim)`). Its name is
 * its id on the wire and in tokens (`claim:<name>|<value>`), so keep it stable.
 */
export interface Claim<Name extends string = string, Kind extends ClaimKind = ClaimKind> {
  /** This claim's value for a session. `false` or `null` leave it unset. */
  (value: ClaimValue<Kind>): ClaimSetting;
  readonly [CLAIM]: true;
  readonly name: Name;
  readonly kind: Kind;
  /** Yes or no (what `declareClaim(name)` declares): a condition in rules, `$.claim(staffClaim)`. */
  boolean(): Claim<Name, "boolean">;
  /** One string, or none: a value rules compare a text field with. */
  string(): Claim<Name, "string">;
  /** One UUID, or none (the session's value must be a UUID): a value rules compare an id or foreign key with. */
  uuid(): Claim<Name, "uuid">;
}

const NAME = /^[A-Za-z][A-Za-z0-9_]*$/;

function makeClaim(name: string, kind: ClaimKind): Claim {
  const setting = (value: unknown): ClaimSetting => Object.freeze({ [CLAIM_SETTING]: true as const, name, kind, value });
  return Object.freeze(
    Object.defineProperties(setting, {
      [CLAIM]: { value: true },
      name: { value: name, enumerable: true },
      kind: { value: kind, enumerable: true },
      boolean: { value: () => makeClaim(name, "boolean") },
      string: { value: () => makeClaim(name, "string") },
      uuid: { value: () => makeClaim(name, "uuid") },
    }),
  ) as unknown as Claim;
}

/**
 * Declares a claim, once, in a file the server and the client both import. It is yes or no unless a kind follows:
 *
 * ```ts
 * export const staffClaim = declareClaim("staff");
 * export const currentTeamClaim = declareClaim("currentTeam").uuid();
 * ```
 *
 * A claim is whatever the session callback sets: it grants exactly what the rules using it say, so the callback
 * checks it, or the rules using it also check membership.
 */
export function declareClaim<const Name extends string>(name: Name): Claim<Name, "boolean"> {
  if (typeof name !== "string" || !NAME.test(name)) {
    throw new Error(`declareClaim(${JSON.stringify(name)}): a claim name starts with a letter and holds only letters, digits and "_"`);
  }
  return makeClaim(name, "boolean") as Claim<Name, "boolean">;
}

export function isClaim(value: unknown): value is Claim {
  return typeof value === "function" && CLAIM in value;
}

export function isClaimSetting(value: unknown): value is ClaimSetting {
  return typeof value === "object" && value !== null && CLAIM_SETTING in value;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Whether a UUID claim's value is a UUID. */
export function isUuid(value: string): boolean {
  return UUID.test(value);
}
