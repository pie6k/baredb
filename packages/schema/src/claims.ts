const CLAIM = Symbol.for("clientdb.claim");
const CLAIM_GRANT = Symbol.for("clientdb.claimGrant");

/** A claim given to one session by the server's session callback: `$staff()` or `$staff(false)` (not granted). */
export interface ClaimGrant<Name extends string = string> {
  readonly [CLAIM_GRANT]: true;
  readonly claim: Name;
  readonly granted: boolean;
}

/**
 * A yes-or-no fact about a signed-in session that isn't a row, such as "has an active staff login". The
 * session callback grants it (`claims: [$staff(isStaff)]`), read rules use it as a condition
 * (`$.or(isTeamMember(team), $staff)`), and the client asks for it (`db.$session.hasClaim($staff)`).
 */
export interface Claim<Name extends string = string> {
  /** A grant of this claim for a session; `enabled: false` leaves it ungranted. */
  (enabled?: boolean): ClaimGrant<Name>;
  readonly [CLAIM]: Name;
  readonly claim: Name;
}

/**
 * Declares a claim, once, in a file both the server and the client import:
 *
 * ```ts
 * export const $staff = declareClaim("staff");
 * ```
 */
export function declareClaim<const Name extends string>(name: Name): Claim<Name> {
  if (typeof name !== "string" || !/^[A-Za-z][A-Za-z0-9_.-]*$/.test(name)) {
    throw new Error(`declareClaim(${JSON.stringify(name)}): a claim name starts with a letter and holds only letters, digits, ".", "_" and "-"`);
  }
  const grant = (enabled = true): ClaimGrant<Name> => {
    return { [CLAIM_GRANT]: true, claim: name, granted: enabled };
  };
  Object.defineProperty(grant, CLAIM, { value: name });
  Object.defineProperty(grant, "claim", { value: name, enumerable: true });
  return grant as Claim<Name>;
}

export function isClaim(value: unknown): value is Claim {
  return typeof value === "function" && CLAIM in value;
}

export function isClaimGrant(value: unknown): value is ClaimGrant {
  return typeof value === "object" && value !== null && CLAIM_GRANT in value;
}
