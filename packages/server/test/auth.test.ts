import { afterEach, describe, expect, it } from "vitest";
import { issuesSchema } from "@baredb/fixtures";
import { generateId } from "@baredb/schema";
import { createFetchHandler, signJwt, verifyJwt } from "@baredb/server";
import { issuesPermissions } from "./issuesPermissions";
import { describePg, freshEngine } from "./pg";

const request = (token: string | null, url = "http://app/api/sync/bootstrap") => new Request(url, { headers: token ? { authorization: `Bearer ${token}` } : {} });

describe("verifyJwt", () => {
  it("trusts HS256 tokens signed with the secret, and nothing else", async () => {
    const viewer = verifyJwt({ secret: "s3cret", issuer: "app", audience: "sync" });
    const now = Math.floor(Date.now() / 1000);
    const good = await signJwt({ sub: "alice", tid: "acme", iss: "app", aud: "sync", exp: now + 60 }, "s3cret");
    expect(await viewer(request(good))).toEqual({ viewer: "alice", tenant: "acme" });
    expect(await viewer(request(await signJwt({ sub: "alice", iss: "app", aud: "sync", exp: now + 60 }, "other")))).toBeNull();
    expect(await viewer(request(await signJwt({ sub: "alice", iss: "app", aud: "sync", exp: now - 1 }, "s3cret")))).toBeNull();
    expect(await viewer(request(await signJwt({ sub: "alice", iss: "app", aud: "web", exp: now + 60 }, "s3cret")))).toBeNull();
    expect(await viewer(request("not.a.jwt"))).toBeNull();
    expect(await viewer(request(null))).toBeNull();
    // WebSockets carry the token in the query string.
    expect(await viewer({ headers: {}, url: `http://app/sync/live?token=${good}` })).toEqual({ viewer: "alice", tenant: "acme" });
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
    const viewer = verifyJwt({
      jwks: "https://auth.example.com/.well-known/jwks.json",
      viewer: (claims) => ({ viewer: `user_${claims.sub}`, tenant: claims.org_id as string }),
      fetch: async () => {
        fetches++;
        return new Response(JSON.stringify({ keys: [jwk] }));
      },
    });
    const token = await sign({ sub: "42", org_id: "acme", exp: Math.floor(Date.now() / 1000) + 60 });
    expect(await viewer(request(token))).toEqual({ viewer: "user_42", tenant: "acme" });
    expect(await viewer(request(token))).toEqual({ viewer: "user_42", tenant: "acme" });
    expect(fetches).toBe(1);
    const tampered = token.slice(0, -4) + (token.endsWith("AAAA") ? "BBBB" : "AAAA");
    expect(await viewer(request(tampered))).toBeNull();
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
    await env.engine.systemWrite([{ op: "create", model: "user", id: alice, data: { id: alice, name: "Alice" } }], { tenant: "default" });
    // The session (here: a cookie) is only readable on the app's origin.
    const handler = createFetchHandler(env.engine, {
      viewer: (req) => (req.headers.get("cookie") === "session=alice" ? alice : null),
      tokens: { secret: "s3cret", ttlSeconds: 60 },
    });
    expect((await handler(new Request("http://app/api/sync/token"))).status).toBe(401);
    const minted = await handler(new Request("http://app/api/sync/token", { headers: { cookie: "session=alice" } }));
    const { token, expiresAt } = (await minted.json()) as { token: string; expiresAt: number };
    expect(expiresAt).toBeGreaterThan(Date.now());
    const bootstrap = await handler(request(token));
    expect(bootstrap.status).toBe(200);
    const meta = JSON.parse((await bootstrap.text()).split("\n")[0]!);
    expect(meta).toMatchObject({ t: "meta", viewer: { model: "user", id: alice } });
    const forged = await handler(request(await signJwt({ sub: alice, exp: Math.floor(Date.now() / 1000) + 60 }, "wrong")));
    expect(forged.status).toBe(401);
  });

  it("names the rule branches that failed in rejections", async () => {
    const env = await freshEngine(issuesSchema, issuesPermissions);
    cleanups.push(env.close);
    const [alice, bob, team, membership] = [generateId(), generateId(), generateId(), generateId()];
    await env.engine.systemWrite([
      { op: "create", model: "user", id: alice, data: { id: alice, name: "Alice" } },
      { op: "create", model: "user", id: bob, data: { id: bob, name: "Bob" } },
      { op: "create", model: "team", id: team, data: { id: team, name: "T" } },
      { op: "create", model: "teamMember", id: membership, data: { id: membership, userId: alice, teamId: team, role: "member" } },
    ], { tenant: "default" });
    const result = await env.engine.mutate({ tenantId: "default", viewerId: bob, clientId: "c" }, { clientId: "c", clientTxId: generateId(), ops: [{ op: "delete", model: "teamMember", id: membership }] });
    expect(result).toMatchObject({ ok: false, rejection: { code: "Forbidden", message: expect.stringContaining("no branch of teamMember.delete holds: admin, self") } });
  });
});
