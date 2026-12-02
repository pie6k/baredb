/**
 * Identity for the sync endpoints. The server trusts exactly one thing: what your `viewer(request)` callback
 * returns, computed from the request's session cookie or a verified token. Nothing in the request body or
 * query names the viewer.
 */

/** The verified viewer: the id of a row of the viewer model (or null), optionally with a tenant. */
export type ViewerResult = string | null | undefined | { readonly viewer: string | null; readonly tenant?: string | null };

export type ViewerFn<R> = (request: R) => ViewerResult | Promise<ViewerResult>;

/** What the engine runs a request as. */
export interface AuthContext {
  readonly tenantId: string;
  /** Viewer id; `null` for anonymous (public, read-only) sessions. */
  readonly viewerId: string | null;
}

/** Engine tenant used when `viewer` returns no tenant (always the case on Prisma tables). */
export const DEFAULT_TENANT = "default";

/** Resolves a `viewer` result: null means "refuse" (401), unless anonymous sessions are allowed. */
export function authContext(result: ViewerResult, anonymous: boolean): AuthContext | null {
  const viewer = typeof result === "object" && result !== null ? result.viewer : (result ?? null);
  const tenant = typeof result === "object" && result !== null ? (result.tenant ?? DEFAULT_TENANT) : DEFAULT_TENANT;
  if (viewer === null && !anonymous) return null;
  return { tenantId: tenant, viewerId: viewer };
}

interface HeadersLike {
  get?(name: string): string | null;
  readonly [name: string]: unknown;
}

/** The client's token: `Authorization: Bearer …` (HTTP) or `?token=` (WebSocket, where browsers can't set headers). */
export function requestToken(request: { readonly headers: HeadersLike | Headers; readonly url: URL | string }): string | null {
  const headers = request.headers as HeadersLike;
  const header = typeof headers.get === "function" ? headers.get("authorization") : ((headers.authorization as string | undefined) ?? null);
  if (header?.startsWith("Bearer ")) return header.slice(7);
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

const ALGORITHMS: Record<string, { import: RsaHashedImportParams | EcKeyImportParams | Algorithm; verify: Algorithm | EcdsaParams }> = {
  RS256: { import: { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, verify: { name: "RSASSA-PKCS1-v1_5" } },
  ES256: { import: { name: "ECDSA", namedCurve: "P-256" }, verify: { name: "ECDSA", hash: "SHA-256" } as EcdsaParams },
  EdDSA: { import: { name: "Ed25519" }, verify: { name: "Ed25519" } },
};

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
        if (!res.ok) throw new Error(`JWKS ${url}: ${res.status}`);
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
  /** Maps verified claims to the viewer. Default: `{ viewer: claims.sub, tenant: claims.tid }`. */
  readonly viewer?: (claims: JwtClaims) => ViewerResult | Promise<ViewerResult>;
  readonly fetch?: typeof fetch;
}

/** The `aud` of sync tokens (`mintSyncToken`): other HS256 tokens signed with the same secret aren't sync tokens. */
export const SYNC_TOKEN_AUDIENCE = "clientdb-sync";

/** Verifies a sync token minted by `mintSyncToken` with `secret`. */
export function verifySyncToken(token: string, secret: string): Promise<JwtClaims | null> {
  return verifyJwtToken(token, { secret, audience: SYNC_TOKEN_AUDIENCE });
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
  const signature = fromBase64url(parts[2]!);
  let valid = false;
  if (header.alg === "HS256" && options.secret) {
    valid = await crypto.subtle.verify("HMAC", await hmacKey(options.secret, "verify"), signature, data);
  } else if (header.alg && ALGORITHMS[header.alg] && findKey) {
    const jwk = await findKey(header.kid);
    if (!jwk) return null;
    const algorithm = ALGORITHMS[header.alg]!;
    const key = await crypto.subtle.importKey("jwk", jwk, algorithm.import, false, ["verify"]);
    valid = await crypto.subtle.verify(algorithm.verify, key, signature, data);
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
 * A `viewer` callback that trusts a signed JWT from `Authorization: Bearer …` (or `?token=` on WebSockets):
 * your auth provider's token verified against its JWKS, or a sync token minted by the handler's `tokens`.
 *
 * ```ts
 * createSyncServer(engine, { viewer: verifyJwt({ jwks: "https://clerk.example.com/.well-known/jwks.json" }) });
 * ```
 */
export function verifyJwt(options: VerifyJwtOptions): (request: { readonly headers: HeadersLike | Headers; readonly url: URL | string }) => Promise<ViewerResult> {
  if (!options.secret && !options.jwks) throw new Error("verifyJwt needs a `secret` (HS256) or a `jwks` URL");
  const production = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env?.NODE_ENV === "production";
  if (options.jwks && !options.audience && !production) {
    console.warn(
      "clientdb: verifyJwt({ jwks }) without `audience` accepts any token your auth provider issued, including ones meant for your other apps. Pass the audience your app's tokens carry.",
    );
  }
  const findKey = options.jwks ? jwksSource(options.jwks, options.fetch ?? globalThis.fetch.bind(globalThis)) : undefined;
  const map = options.viewer ?? ((claims: JwtClaims) => ({ viewer: typeof claims.sub === "string" ? claims.sub : null, tenant: typeof claims.tid === "string" ? claims.tid : null }));
  return async (request) => {
    const token = requestToken(request);
    if (!token) return null;
    const claims = await verifyJwtToken(token, options, findKey);
    return claims ? map(claims) : null;
  };
}

export interface SyncTokenOptions {
  /** Secret used to sign sync tokens (keep it server-side, e.g. `process.env.CLIENTDB_SECRET`). */
  readonly secret: string;
  /** Lifetime in seconds (default 300). The client fetches a new one before it expires. */
  readonly ttlSeconds?: number;
}

/** Mints a short-lived sync token for an already verified viewer. */
export async function mintSyncToken(context: AuthContext, options: SyncTokenOptions): Promise<{ token: string; expiresAt: number }> {
  const now = Math.floor(Date.now() / 1000);
  const exp = now + (options.ttlSeconds ?? 300);
  const token = await signJwt({ sub: context.viewerId ?? undefined, tid: context.tenantId, aud: SYNC_TOKEN_AUDIENCE, iat: now, exp }, options.secret);
  return { token, expiresAt: exp * 1000 };
}
