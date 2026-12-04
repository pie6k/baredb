import { afterEach, describe, expect, it, vi } from "vitest";
import { clientHeaders } from "@clientdb/core";
import { issuesSchema } from "@clientdb/fixtures";
import { generateId } from "@clientdb/schema";
import { createFetchHandler, createSession, createSyncServer, mintSyncToken, signJwt, verifyJwt } from "@clientdb/server";
import { issuesPermissions } from "./issuesPermissions";
import { describePg, freshEngine } from "./pg";

const SECRET = "a-sync-token-secret-of-at-least-32-characters";
const request = (token: string | null, url = "http://app/api/sync/bootstrap") => new Request(url, { headers: { ...clientHeaders({ schema: issuesSchema.id, clientId: "test-client" }), ...(token ? { authorization: `Bearer ${token}` } : {}) } });

describe("verifyJwt", () => {
  it("trusts HS256 tokens signed with the secret, and nothing else", async () => {
    const session = verifyJwt({ secret: SECRET, issuer: "app", audience: "sync" });
    const now = Math.floor(Date.now() / 1000);
    const good = await signJwt({ sub: "alice", iss: "app", aud: "sync", exp: now + 60 }, SECRET);
    expect(await session(request(good))).toEqual({ viewer: "alice" });
    expect(await session(request(await signJwt({ sub: "alice", iss: "app", aud: "sync", exp: now + 60 }, "other")))).toBeNull();
    expect(await session(request(await signJwt({ sub: "alice", iss: "app", aud: "sync", exp: now - 1 }, SECRET)))).toBeNull();
    expect(await session(request(await signJwt({ sub: "alice", iss: "app", aud: "web", exp: now + 60 }, SECRET)))).toBeNull();
    // A token without an expiry never expires: refused.
    expect(await session(request(await signJwt({ sub: "alice", iss: "app", aud: "sync" }, SECRET)))).toBeNull();
    expect(await session(request("not.a.jwt"))).toBeNull();
    expect(await session(request(null))).toBeNull();
    // WebSocket upgrades carry the token in the query string; plain HTTP requests never do.
    expect(await session({ headers: { upgrade: "websocket" }, url: `http://app/sync/live?token=${good}` })).toEqual({ viewer: "alice" });
    expect(await session({ headers: {}, url: `http://app/sync/bootstrap?token=${good}` })).toBeNull();
  });

  it("verifies ES256 tokens against a JWKS endpoint (Clerk, Supabase, Auth0, …) and maps claims", async () => {
    const pair = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
    const jwk = { ...(await crypto.subtle.exportKey("jwk", pair.publicKey)), kid: "k1", alg: "ES256" };
    const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64url");
    const sign = async (claims: object) => {
      const head = b64(new TextEncoder().encode(JSON.stringify({ alg: "ES256", kid: "k1" })));
      const body = b64(new TextEncoder().encode(JSON.stringify(claims)));
      const signature = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, pair.privateKey, new TextEncoder().encode(`${head}.${body}`));
      return `${head}.${body}.${b64(new Uint8Array(signature))}`;
    };
    let fetches = 0;
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    verifyJwt({ jwks: "https://auth.example.com/.well-known/jwks.json" });
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/without `audience` accepts any token/));
    warn.mockRestore();
    const session = verifyJwt({
      jwks: "https://auth.example.com/.well-known/jwks.json",
      audience: "app",
      session: (claims) => {
        return { viewer: `user_${claims.sub}`, tenant: claims.org_id as string };
      },
      fetch: async () => {
        fetches++;
        return new Response(JSON.stringify({ keys: [jwk] }));
      },
    });
    const token = await sign({ sub: "42", org_id: "acme", aud: "app", exp: Math.floor(Date.now() / 1000) + 60 });
    expect(await session(request(token))).toEqual({ viewer: "user_42", tenant: "acme" });
    expect(await session(request(token))).toEqual({ viewer: "user_42", tenant: "acme" });
    expect(fetches).toBe(1);
    const tampered = token.slice(0, -4) + (token.endsWith("AAAA") ? "BBBB" : "AAAA");
    expect(await session(request(tampered))).toBeNull();
  });

  it("refuses malformed signatures and keys of another algorithm instead of failing the request", async () => {
    const ec = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
    const rsa = (await crypto.subtle.generateKey({ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
    const keys = [
      { ...(await crypto.subtle.exportKey("jwk", rsa.publicKey)), kid: "rsa", alg: "RS256" },
      { ...(await crypto.subtle.exportKey("jwk", ec.publicKey)), kid: "ec-for-rs", alg: "RS256" },
      { ...(await crypto.subtle.exportKey("jwk", ec.publicKey)), kid: "ec-encryption", use: "enc" },
    ];
    const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64url");
    const sign = async (header: object, key: CryptoKey, algorithm: AlgorithmIdentifier | EcdsaParams) => {
      const head = b64(new TextEncoder().encode(JSON.stringify(header)));
      const body = b64(new TextEncoder().encode(JSON.stringify({ sub: "mallory", aud: "app", exp: Math.floor(Date.now() / 1000) + 60 })));
      const signature = await crypto.subtle.sign(algorithm, key, new TextEncoder().encode(`${head}.${body}`));
      return `${head}.${body}.${b64(new Uint8Array(signature))}`;
    };
    const session = verifyJwt({ jwks: "https://auth.example.com/jwks", audience: "app", fetch: async () => new Response(JSON.stringify({ keys })) });
    const ecdsa = { name: "ECDSA", hash: "SHA-256" };
    // An ES256 token naming an RSA key, an EC key published for RS256, and one published for encryption.
    expect(await session(request(await sign({ alg: "ES256", kid: "rsa" }, ec.privateKey, ecdsa)))).toBeNull();
    expect(await session(request(await sign({ alg: "ES256", kid: "ec-for-rs" }, ec.privateKey, ecdsa)))).toBeNull();
    expect(await session(request(await sign({ alg: "ES256", kid: "ec-encryption" }, ec.privateKey, ecdsa)))).toBeNull();
    const good = await sign({ alg: "RS256", kid: "rsa" }, rsa.privateKey, { name: "RSASSA-PKCS1-v1_5" });
    expect(await session(request(good))).toEqual({ viewer: "mallory" });
    const [head, body] = good.split(".");
    expect(await session(request(`${head}.${body}.not*base64`))).toBeNull();
    expect(await verifyJwt({ secret: "a-sync-token-secret-of-at-least-32-characters" })(request(`${head}.${body}.%%%`))).toBeNull();
  });

  it("refuses secrets too short to resist guessing", async () => {
    const short = "s3cret";
    expect(() => verifyJwt({ secret: short })).toThrow(/at least 32 characters/);
    await expect(mintSyncToken(createSession("alice"), { secret: short })).rejects.toThrow(/at least 32 characters/);
    const engine = {} as Parameters<typeof createFetchHandler>[0];
    expect(() => createFetchHandler(engine, { tokens: { secret: short } })).toThrow(/at least 32 characters/);
    expect(() => createSyncServer(engine, { tokens: { secret: short }, start: false })).toThrow(/at least 32 characters/);
  });
});

describePg("identity on the sync endpoints", () => {
  const cleanups: (() => Promise<void>)[] = [];
  afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  });

  it("mints short-lived sync tokens for the signed-in viewer and accepts them instead of the session", async () => {
    const env = await freshEngine(issuesSchema, issuesPermissions);
    cleanups.push(env.close);
    const alice = generateId();
    await env.engine.systemWrite([{ type: "create", model: "user", id: alice, data: { id: alice, name: "Alice" } }], { tenant: "default" });
    // The session (here: a cookie) is only readable on the app's origin.
    const handler = createFetchHandler(env.engine, {
      session: (incoming) => (incoming.headers.get("cookie") === "session=alice" ? { viewer: alice } : null),
      tokens: { secret: SECRET, ttlSeconds: 60 },
    });
    expect((await handler(new Request("http://app/api/sync/token", { headers: { "clientdb-protocol": "4" } }))).status).toBe(401);
    const minted = await handler(new Request("http://app/api/sync/token", { headers: { cookie: "session=alice", "clientdb-protocol": "4" } }));
    const { token, expiresAt } = (await minted.json()) as { token: string; expiresAt: number };
    expect(expiresAt).toBeGreaterThan(Date.now());
    const bootstrap = await handler(request(token));
    expect(bootstrap.status).toBe(200);
    const meta = JSON.parse((await bootstrap.text()).split("\n")[0]!);
    expect(meta).toMatchObject({ type: "meta", viewer: { model: "user", id: alice } });
    const forged = await handler(request(await signJwt({ sub: alice, exp: Math.floor(Date.now() / 1000) + 60 }, "wrong")));
    expect(forged.status).toBe(401);
    // Signed with the same secret but not a sync token (no clientdb-sync audience), e.g. another app's token.
    const other = await handler(request(await signJwt({ sub: alice, exp: Math.floor(Date.now() / 1000) + 60 }, SECRET)));
    expect(other.status).toBe(401);
  });

  it("names the rule branches that failed in rejections", async () => {
    const env = await freshEngine(issuesSchema, issuesPermissions);
    cleanups.push(env.close);
    const [alice, bob, team, membership] = [generateId(), generateId(), generateId(), generateId()];
    await env.engine.systemWrite([
      { type: "create", model: "user", id: alice, data: { id: alice, name: "Alice" } },
      { type: "create", model: "user", id: bob, data: { id: bob, name: "Bob" } },
      { type: "create", model: "team", id: team, data: { id: team, name: "T" } },
      { type: "create", model: "teamMember", id: membership, data: { id: membership, userId: alice, teamId: team, role: "member" } },
      { type: "create", model: "teamMember", id: generateId(), data: { id: generateId(), userId: bob, teamId: team, role: "member" } },
    ], { tenant: "default" });
    const result = await env.engine.mutate({ session: createSession(bob), clientId: "c" }, { clientId: "c", clientTransactionId: generateId(), operations: [{ type: "delete", model: "teamMember", id: membership }] });
    expect(result).toMatchObject({ ok: false, rejection: { code: "Forbidden", message: "teamMember.delete (admin: no, self: no)" } });
  });
});
