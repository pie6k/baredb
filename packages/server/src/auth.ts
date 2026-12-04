import type { LoadMode, SessionClaims } from "@clientdb/core";
import type { AnySchema, ClaimInputs, ClaimTypes } from "@clientdb/schema";

/**
 * Identity for the sync endpoints. The server trusts exactly one thing: what your `session(request)` callback
 * returns, computed from the request's session cookie or a verified token. Nothing in the request body or
 * query names the viewer.
 */

/** What your `session(request)` callback returns for a signed-in request (`null` when nobody is signed in). */
export interface SyncSession<S extends AnySchema = AnySchema> {
  /** The id of the signed-in user's row of the viewer model. */
  readonly viewer: string;
  /**
   * The session's claims, declared in the schema: `{ staff: isStaff, currentTeam: teamId }`. A claim is whatever you
   * set here, and grants exactly what the rules using it say: check it here (that the viewer belongs to the team),
   * or write the rules to check membership too. Leaving a claim out is the same as `false`, `null` or `[]`.
   */
  readonly claims?: ClaimInputs<S["claims"]>;
  /** The session may read but not write: the server refuses its writes with `ReadOnly`. */
  readonly readOnly?: boolean;
  /** The tenant of engine-owned tables (default `"default"`; Prisma tables have only that one). */
  readonly tenant?: string;
  /**
   * The most this session's client may download at once (default `"schema"`). `"lazy"`: rows by id, unique field
   * or relation, and server queries; no bootstrap rows, no whole-model reads. `"schema"`: also the schema's eager
   * models at startup and whole-model reads. `"all"`: also every model at startup (`createDatabaseClient({ load: "all" })`).
   * A client asking for more is refused with `NotAllowed`.
   */
  readonly load?: LoadMode;
  /** The session may repair rows with `forceSync` (default false). */
  readonly forceSync?: boolean;
}

/**
 * A signed-out request in a tenant other than the default one: served like `null` (anonymous, read-only, only
 * `public` rows) when the route serves signed-out requests (`anonymous: true`), refused otherwise.
 */
export interface AnonymousSyncSession {
  readonly viewer: null;
  readonly tenant: string;
}

export type SessionResult<S extends AnySchema = AnySchema> = SyncSession<S> | AnonymousSyncSession | null | undefined;

export type SessionFn<R, S extends AnySchema = AnySchema> = (request: R) => SessionResult<S> | Promise<SessionResult<S>>;

/** What the engine runs a request as: a verified session, or an anonymous one (`viewer: null`, read-only). */
export interface Session {
  readonly viewer: string | null;
  readonly tenant: string;
  /** The claims the session callback set (`true`, a value or a list of values), by name; unset ones are absent. */
  readonly claims: SessionClaims;
  readonly readOnly: boolean;
  /** The most the session's client may download at once (see `SyncSession.load`). */
  readonly load: LoadMode;
  readonly forceSync: boolean;
}

/** Engine tenant used when the session names none (always the case on Prisma tables). */
export const DEFAULT_TENANT = "default";

/** The session of signed-out requests on routes that serve them (`anonymous: true`). */
export const ANONYMOUS_SESSION: Session = Object.freeze({ viewer: null, tenant: DEFAULT_TENANT, claims: Object.freeze({}) as SessionClaims, readOnly: true, load: "schema", forceSync: false });

/**
 * A session for calling the engine directly (`engine.bootstrap(session)` in tests and jobs); `null`: anonymous. Pass
 * the schema to check `claims` against its declarations.
 */
export function createSession<S extends AnySchema = AnySchema>(
  viewer: string | null,
  options: {
    readonly claims?: ClaimInputs<S["claims"]>;
    readonly readOnly?: boolean;
    readonly tenant?: string;
    readonly load?: LoadMode;
    readonly forceSync?: boolean;
    readonly schema?: S;
  } = {},
): Session {
  if (viewer === null) return { ...ANONYMOUS_SESSION, tenant: options.tenant ?? DEFAULT_TENANT };
  const { schema, ...session } = options;
  return checkedSession({ viewer, ...session } as SyncSession, false, schema?.claims);
}

/**
 * Resolves what `session(request)` returned: null means "refuse" (401) unless signed-out requests are served
 * (`anonymous`). `readOnly` (the route's option) makes every session read-only. `claims` are the schema's
 * declarations the session's claims are checked against.
 */
export function resolveSession(result: SessionResult, options: { readonly anonymous: boolean; readonly readOnly: boolean; readonly claims?: ClaimTypes }): Session | null {
  if (result === null || result === undefined) return options.anonymous ? ANONYMOUS_SESSION : null;
  if (result.viewer === null) return options.anonymous ? { ...ANONYMOUS_SESSION, tenant: result.tenant ?? DEFAULT_TENANT } : null;
  return checkedSession(result, options.readOnly, options.claims);
}

function checkedSession(result: SyncSession, readOnly: boolean, declared: ClaimTypes | undefined): Session {
  if (typeof result !== "object" || typeof result.viewer !== "string" || result.viewer === "") {
    throw new Error("clientdb: session() must return { viewer, claims?, readOnly?, tenant?, load?, forceSync? } with the viewer's id, or null when nobody is signed in");
  }
  if (result.load !== undefined && !isLoadMode(result.load)) throw new Error(`clientdb: session() returned load: ${JSON.stringify(result.load)}; use "lazy", "schema" or "all"`);
  return {
    viewer: result.viewer,
    tenant: result.tenant ?? DEFAULT_TENANT,
    claims: normalizeClaims(result.claims, declared, "session()"),
    readOnly: readOnly || result.readOnly === true,
    load: result.load ?? "schema",
    forceSync: result.forceSync === true,
  };
}

/**
 * A session's claims as `Session.claims` holds them: `true` for a set yes-or-no claim, a value, or a sorted list of
 * values; unset ones (`false`, `null`, `[]`, left out) are absent. With `declared` (the schema's `claims`), each
 * must be declared and of its declared kind.
 */
export function normalizeClaims(claims: unknown, declared: ClaimTypes | undefined, where: string): SessionClaims {
  if (claims === undefined || claims === null) return EMPTY_CLAIMS;
  if (typeof claims !== "object" || Array.isArray(claims)) {
    throw new Error(`clientdb: ${where} claims must be an object of the schema's claims, like claims: { staff: isStaff, currentTeam: teamId }`);
  }
  const out: Record<string, true | string | readonly string[]> = {};
  for (const name of Object.keys(claims).sort()) {
    const value = (claims as Record<string, unknown>)[name];
    const kind = declared?.[name]?.kind;
    if (declared && !kind) {
      const known = Object.keys(declared);
      throw new Error(`clientdb: ${where} set the claim "${name}", which the schema doesn't declare (${known.length ? `declared: ${known.join(", ")}` : "declare it in the schema's claims"})`);
    }
    const wrong = (expected: string) => new Error(`clientdb: ${where} set claims.${name} to ${JSON.stringify(value)}; it holds ${expected}`);
    if (value === undefined || value === null || value === false) continue;
    if (value === true) {
      if (kind && kind !== "boolean") throw wrong(kind === "string" || kind === "id" ? "one string, or null" : "a list of strings");
      out[name] = true;
    } else if (typeof value === "string") {
      if (kind && kind !== "string" && kind !== "id") throw wrong(kind === "boolean" ? "true or false" : "a list of strings");
      out[name] = claimValue(value, name, where);
    } else if (Array.isArray(value)) {
      if (kind && kind !== "strings" && kind !== "ids") throw wrong(kind === "boolean" ? "true or false" : "one string, or null");
      const values = new Set<string>();
      for (const each of value) {
        if (typeof each !== "string") throw wrong("a list of strings");
        values.add(claimValue(each, name, where));
      }
      if (values.size) out[name] = Object.freeze([...values].sort());
    } else throw wrong("true or false, a string, or a list of strings");
  }
  return Object.freeze(out);
}

const EMPTY_CLAIMS: SessionClaims = Object.freeze({});

function claimValue(value: string, name: string, where: string): string {
  if (value === "") throw new Error(`clientdb: ${where} set claims.${name} to an empty string; use null when the session has none`);
  if (value.includes("\u001f")) throw new Error(`clientdb: ${where} set claims.${name} to a value with a control character (U+001F)`);
  return value;
}

/** Whether two sessions' claims are the same. */
export function sameClaims(a: SessionClaims, b: SessionClaims): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

export function isLoadMode(value: unknown): value is LoadMode {
  return value === "lazy" || value === "schema" || value === "all";
}

interface HeadersLike {
  get?(name: string): string | null;
  readonly [name: string]: unknown;
}

/**
 * The client's token: `Authorization: Bearer …`, or `?token=` on a WebSocket upgrade, where browsers can't set
 * headers. Plain HTTP requests never read the query string: URLs end up in logs, history and Referer headers.
 */
export function requestToken(request: { readonly headers: HeadersLike | Headers; readonly url: URL | string }): string | null {
  const headers = request.headers as HeadersLike;
  const header = (name: string) => {
    return typeof headers.get === "function" ? headers.get(name) : ((headers[name] as string | undefined) ?? null);
  };
  const authorization = header("authorization");
  if (authorization?.startsWith("Bearer ")) return authorization.slice(7);
  if (header("upgrade")?.toLowerCase() !== "websocket") return null;
  return new URL(request.url).searchParams.get("token");
}

/* ------------------------------------------------------------------------------------------------
 * JWT (HS256 / RS256 / ES256 / EdDSA) with WebCrypto
 * ---------------------------------------------------------------------------------------------- */

export type JwtClaims = Record<string, unknown> & { readonly sub?: string; readonly exp?: number; readonly nbf?: number; readonly iss?: string; readonly aud?: string | string[] };

const encoder = new TextEncoder();

function base64url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromBase64url(text: string): Uint8Array<ArrayBuffer> {
  const binary = atob(text.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((text.length + 3) % 4));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

const ALGORITHMS: Record<string, { kty: string; import: RsaHashedImportParams | EcKeyImportParams | Algorithm; verify: Algorithm | EcdsaParams }> = {
  RS256: { kty: "RSA", import: { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, verify: { name: "RSASSA-PKCS1-v1_5" } },
  ES256: { kty: "EC", import: { name: "ECDSA", namedCurve: "P-256" }, verify: { name: "ECDSA", hash: "SHA-256" } as EcdsaParams },
  EdDSA: { kty: "OKP", import: { name: "Ed25519" }, verify: { name: "Ed25519" } },
};

/** Shorter HS256 secrets can be guessed offline from a single token. */
export const MIN_SECRET_LENGTH = 32;

/** Throws unless `secret` is long enough to sign tokens with. */
export function assertSecret(secret: string, where: string): void {
  if (typeof secret !== "string" || secret.length < MIN_SECRET_LENGTH) {
    throw new Error(`${where}: the secret must be at least ${MIN_SECRET_LENGTH} characters, e.g. \`openssl rand -base64 32\``);
  }
}

function hmacKey(secret: string, usage: "sign" | "verify") {
  return crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, [usage]);
}

/** Signs `claims` as an HS256 JWT. */
export async function signJwt(claims: JwtClaims, secret: string): Promise<string> {
  const head = base64url(encoder.encode(JSON.stringify({ alg: "HS256", typ: "JWT" })));
  const body = base64url(encoder.encode(JSON.stringify(claims)));
  const signature = await crypto.subtle.sign("HMAC", await hmacKey(secret, "sign"), encoder.encode(`${head}.${body}`));
  return `${head}.${body}.${base64url(new Uint8Array(signature))}`;
}

interface Jwk extends JsonWebKey {
  readonly kid?: string;
  readonly alg?: string;
}

function jwksSource(url: string, fetchImpl: typeof fetch) {
  let keys: Promise<readonly Jwk[]> | null = null;
  let fetchedAt = 0;
  const load = () => {
    fetchedAt = Date.now();
    keys = fetchImpl(url)
      .then((res) => {
        if (!res.ok) throw new Error(`Fetching the JSON Web Key Set from ${url} failed with HTTP ${res.status}`);
        return res.json() as Promise<{ keys: Jwk[] }>;
      })
      .then((body) => body.keys)
      .catch((error: Error) => {
        keys = null;
        throw error;
      });
    return keys;
  };
  return async (kid: string | undefined): Promise<Jwk | undefined> => {
    const current = keys && Date.now() - fetchedAt < 10 * 60_000 ? await keys : await load();
    const found = current.find((key) => key.kid === kid) ?? (kid ? undefined : current[0]);
    // Unknown key id: the provider may have rotated keys since we fetched them.
    if (!found && Date.now() - fetchedAt > 30_000) return (await load()).find((key) => key.kid === kid);
    return found;
  };
}

export interface VerifyJwtOptions {
  /** Shared secret for HS256 tokens (e.g. the sync tokens minted by the handler's `tokens` option). */
  readonly secret?: string;
  /** JWKS URL of your auth provider for RS256 / ES256 / EdDSA tokens (Clerk, Supabase, Auth0, …). */
  readonly jwks?: string;
  readonly issuer?: string;
  readonly audience?: string;
  /** The session of a verified token, from its JWT claims (or null to refuse it). Default: `{ viewer: claims.sub }`. */
  readonly session?: (claims: JwtClaims) => SyncSession | null | Promise<SyncSession | null>;
  readonly fetch?: typeof fetch;
}

/** The `aud` of sync tokens (`mintSyncToken`): other HS256 tokens signed with the same secret aren't sync tokens. */
export const SYNC_TOKEN_AUDIENCE = "clientdb-sync";

/** A verified sync token: the session it carries and when it expires (epoch ms). */
export interface SyncTokenSession {
  readonly session: Session;
  readonly expiresAt: number;
}

/** Verifies a sync token minted by `mintSyncToken` with `secret`: the session it carries, or null. */
export async function verifySyncToken(token: string, secret: string): Promise<SyncTokenSession | null> {
  const claims = await verifyJwtToken(token, { secret, audience: SYNC_TOKEN_AUDIENCE });
  if (!claims) return null;
  const tenant = typeof claims.tenant === "string" ? claims.tenant : DEFAULT_TENANT;
  let granted: SessionClaims;
  try {
    granted = normalizeClaims(claims.claims ?? {}, undefined, "sync token");
  } catch {
    return null;
  }
  const session: Session =
    typeof claims.sub === "string"
      ? {
          viewer: claims.sub,
          tenant,
          claims: granted,
          readOnly: claims.readOnly === true,
          load: isLoadMode(claims.load) ? claims.load : "schema",
          forceSync: claims.forceSync === true,
        }
      : { ...ANONYMOUS_SESSION, tenant };
  return { session, expiresAt: (claims.exp as number) * 1000 };
}

function decodedSignature(text: string): Uint8Array<ArrayBuffer> | null {
  try {
    return fromBase64url(text);
  } catch {
    return null;
  }
}

/**
 * Verifies a JWT and returns its claims, or null when it is malformed, badly signed, expired, without an
 * expiry (`exp`), or for someone else.
 */
export async function verifyJwtToken(token: string, options: VerifyJwtOptions, findKey?: (kid: string | undefined) => Promise<Jwk | undefined>): Promise<JwtClaims | null> {
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  let header: { alg?: string; kid?: string };
  let claims: JwtClaims;
  try {
    header = JSON.parse(new TextDecoder().decode(fromBase64url(parts[0]!)));
    claims = JSON.parse(new TextDecoder().decode(fromBase64url(parts[1]!)));
  } catch {
    return null;
  }
  const data = encoder.encode(`${parts[0]}.${parts[1]}`);
  let valid = false;
  if (header.alg === "HS256" && options.secret) {
    const signature = decodedSignature(parts[2]!);
    valid = signature !== null && (await crypto.subtle.verify("HMAC", await hmacKey(options.secret, "verify"), signature, data));
  } else if (header.alg && Object.hasOwn(ALGORITHMS, header.alg) && findKey) {
    const jwk = await findKey(header.kid);
    const algorithm = ALGORITHMS[header.alg]!;
    // The key must be published for this algorithm: a token can't pick how its key is read.
    if (!jwk || jwk.kty !== algorithm.kty || (jwk.alg !== undefined && jwk.alg !== header.alg) || (jwk.use !== undefined && jwk.use !== "sig")) return null;
    const signature = decodedSignature(parts[2]!);
    if (!signature) return null;
    try {
      const key = await crypto.subtle.importKey("jwk", jwk, algorithm.import, false, ["verify"]);
      valid = await crypto.subtle.verify(algorithm.verify, key, signature, data);
    } catch {
      return null;
    }
  }
  if (!valid) return null;
  const now = Date.now() / 1000;
  if (typeof claims.exp !== "number" || now >= claims.exp) return null;
  if (typeof claims.nbf === "number" && now < claims.nbf) return null;
  if (options.issuer && claims.iss !== options.issuer) return null;
  if (options.audience && !(Array.isArray(claims.aud) ? claims.aud : [claims.aud]).includes(options.audience)) return null;
  return claims;
}

/**
 * A `session` callback that trusts a signed JWT from `Authorization: Bearer …` (or `?token=` on WebSockets):
 * your auth provider's token verified against its JWKS (or an HS256 `secret`).
 *
 * ```ts
 * createSyncServer(engine, {
 *   session: verifyJwt({
 *     jwks: "https://clerk.example.com/.well-known/jwks.json",
 *     audience: "framecast",
 *     session: (claims) => {
 *       return { viewer: String(claims.sub) };
 *     },
 *   }),
 * });
 * ```
 */
export function verifyJwt(options: VerifyJwtOptions): (request: { readonly headers: HeadersLike | Headers; readonly url: URL | string }) => Promise<SyncSession | null> {
  if (!options.secret && !options.jwks) throw new Error("verifyJwt needs a `secret` (HS256) or a `jwks` URL");
  if (options.secret !== undefined) assertSecret(options.secret, "verifyJwt");
  const production = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env?.NODE_ENV === "production";
  if (options.jwks && !options.audience && !production) {
    console.warn(
      "clientdb: verifyJwt({ jwks }) without `audience` accepts any token your auth provider issued, including ones meant for your other apps. Pass the audience your app's tokens carry.",
    );
  }
  const findKey = options.jwks ? jwksSource(options.jwks, options.fetch ?? globalThis.fetch.bind(globalThis)) : undefined;
  const toSession = options.session ?? ((claims: JwtClaims) => (typeof claims.sub === "string" && claims.sub ? { viewer: claims.sub } : null));
  return async (request) => {
    const token = requestToken(request);
    if (!token) return null;
    const claims = await verifyJwtToken(token, options, findKey);
    return claims ? toSession(claims) : null;
  };
}

export interface SyncTokenOptions {
  /** Secret used to sign sync tokens (keep it server-side, e.g. `process.env.CLIENTDB_SECRET`). */
  readonly secret: string;
  /**
   * Lifetime in seconds (default 300). The client renews its token before it expires, and live WebSockets check
   * their session again at this interval: a token's session on renewal, a cookie's by calling `session()` again.
   */
  readonly ttlSeconds?: number;
}

export const DEFAULT_TOKEN_TTL_SECONDS = 300;

/** Mints a short-lived sync token carrying a verified session: viewer, tenant, claims, read-only, load and forceSync. */
export async function mintSyncToken(session: Session, options: SyncTokenOptions): Promise<{ token: string; expiresAt: number }> {
  assertSecret(options.secret, "mintSyncToken");
  const now = Math.floor(Date.now() / 1000);
  const exp = now + (options.ttlSeconds ?? DEFAULT_TOKEN_TTL_SECONDS);
  const token = await signJwt(
    {
      sub: session.viewer ?? undefined,
      tenant: session.tenant,
      claims: session.claims,
      readOnly: session.readOnly,
      load: session.load,
      forceSync: session.forceSync,
      aud: SYNC_TOKEN_AUDIENCE,
      iat: now,
      exp,
    },
    options.secret,
  );
  return { token, expiresAt: exp * 1000 };
}
