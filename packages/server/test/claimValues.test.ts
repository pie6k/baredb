import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, expectTypeOf, it } from "vitest";
import type { WireTransaction } from "@clientdb/core";
import { createDatabaseClient } from "@clientdb/client";
import { createSchema, declareClaim, generateId, model, t } from "@clientdb/schema";
import {
  AccessCompileError,
  compilePlan,
  connectClient,
  createSession,
  createSyncServer,
  defineModelRules,
  definePermissions,
  defineRule,
  mintSyncToken,
  requestToken,
  resolveSession,
  verifySyncToken,
  type SyncEngine,
} from "@clientdb/server";
import { describePg, freshEngine } from "./pg";

/**
 * A chat app with one team per host (`acme.chat.example`): the session's `currentTeam` claim says which team the host
 * shows. Channels belong to a team and appear in every team they're linked to (shared channels). Requests are
 * links a team sends; one can be shared with a person of another team.
 */
const user = model({ name: t.string() }, { load: "eager" });
const team = model({ name: t.string() }, { load: "eager" });
const membership = model({ team: t.belongsTo("team", { inverse: "memberships" }), user: t.belongsTo("user", { inverse: "memberships" }), role: t.enum(["member", "admin"]) }, { load: "eager" });
const channel = model({ team: t.belongsTo("team", { inverse: "channels" }), name: t.string() }, { load: "eager" });
const channelLink = model({ channel: t.belongsTo("channel", { inverse: "links", onDelete: "cascade" }), team: t.belongsTo("team", { inverse: "channelLinks" }) }, { load: "eager" });
const message = model({ channel: t.belongsTo("channel", { inverse: "messages", onDelete: "cascade" }), author: t.belongsTo("user", { inverse: "messages" }), body: t.string() }, { load: "eager" });
const tag = model({ team: t.belongsTo("team", { inverse: "tags" }), name: t.string() }, { load: "eager" });
const request = model({ team: t.belongsTo("team", { inverse: "requests" }), title: t.string() }, { load: "eager" });
const requestShare = model({ request: t.belongsTo("request", { inverse: "shares", onDelete: "cascade" }), user: t.belongsTo("user", { inverse: "requestShares" }) }, { load: "eager" });

const chatSchema = createSchema({ user, team, membership, channel, channelLink, message, tag, request, requestShare });

/** The team this host shows. */
const currentTeamClaim = declareClaim("currentTeam").uuid();
const staffClaim = declareClaim("staff");
const regionClaim = declareClaim("region").string();

/** Any of the viewer's teams: the team switcher. */
const memberOfAnyTeam = defineRule(chatSchema, "team", (team, $) => team.memberships.some((membership) => membership.userId.is($.viewer.id)), { name: "team.member" });
/** A member of the team, and the team is the one this session is about. */
const memberOf = defineRule(chatSchema, "team", (team, $) => $.and(memberOfAnyTeam(team), team.id.is($.claim(currentTeamClaim))));
const adminOf = defineRule(chatSchema, "team", (team, $) => {
  const isAdmin = team.memberships.some((membership) => $.and(membership.userId.is($.viewer.id), membership.role.is("admin")));
  return $.and(isAdmin, team.id.is($.claim(currentTeamClaim)));
});

const chatRules = [
  defineModelRules(chatSchema, "user", {
    read: (user, $) => $.or(user.id.is($.viewer.id), user.memberships.some((membership) => memberOf(membership.team))),
  }),
  defineModelRules(chatSchema, "team", { read: (team) => memberOfAnyTeam(team) }),
  defineModelRules(chatSchema, "membership", { read: (membership, $) => $.or(membership.userId.is($.viewer.id), memberOf(membership.team)) }),
  defineModelRules(chatSchema, "channel", {
    read: (channel) => channel.links.some((link) => memberOf(link.team)),
    update: { when: (channel) => adminOf(channel.team), fields: ["name"] },
  }),
  defineModelRules(chatSchema, "channelLink", {
    read: (link, $) => $.canRead(link.channel),
    create: { when: (link, $) => $.and($.canRead(link.channel), adminOf(link.channel.team)) },
  }),
  defineModelRules(chatSchema, "message", {
    read: (message, $) => $.canRead(message.channel),
    create: { when: (message, $) => $.canRead(message.channel), enforce: ($) => ({ authorId: $.viewer.id }) },
  }),
  defineModelRules(chatSchema, "tag", {
    read: (tag) => memberOf(tag.team),
    create: { when: (tag) => memberOf(tag.team), enforce: ($) => ({ teamId: $.claim(currentTeamClaim) }) },
  }),
  defineModelRules(chatSchema, "request", {
    // A request shared with one person of another team shows on every host of theirs: that branch doesn't use the claim.
    read: (request, $) => $.anyOf({ team: memberOf(request.team), sharedWithMe: request.shares.some((share) => share.userId.is($.viewer.id)) }),
  }),
  defineModelRules(chatSchema, "requestShare", { read: (share, $) => $.or(share.userId.is($.viewer.id), $.canRead(share.request)) }),
];
const chatPermissions = definePermissions(chatSchema, chatRules);

const ids = {
  ann: generateId(),
  bob: generateId(),
  cy: generateId(),
  acme: generateId(),
  beta: generateId(),
  gamma: generateId(),
  annInAcme: generateId(),
  annInBeta: generateId(),
  bobInBeta: generateId(),
  cyInAcme: generateId(),
  cyInGamma: generateId(),
  general: generateId(),
  launch: generateId(),
  betaInternal: generateId(),
  partners: generateId(),
  generalInAcme: generateId(),
  launchInBeta: generateId(),
  launchInAcme: generateId(),
  betaInternalInBeta: generateId(),
  partnersInGamma: generateId(),
  partnersInBeta: generateId(),
  hello: generateId(),
  launchNote: generateId(),
  secretNote: generateId(),
  acmeTag: generateId(),
  betaTag: generateId(),
  acmeRequest: generateId(),
  gammaRequest: generateId(),
  gammaRequestToBob: generateId(),
};

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const until = async (predicate: () => boolean, timeoutMs = 8000) => {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error("timed out waiting for condition");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
};

const create = (model: string, id: string, data: Record<string, unknown>) => ({ type: "create" as const, model, id, data: { id, ...data } });

/**
 * Ann is in Acme and Beta, Bob in Beta, Cy in Acme and Gamma. #general is Acme's; #launch is Beta's, shared with Acme;
 * #beta-internal is Beta's only; #partners is Gamma's, shared with Beta.
 */
async function chat() {
  const env = await freshEngine(chatSchema, chatPermissions);
  cleanups.push(env.close);
  await env.engine.systemWrite([
    create("user", ids.ann, { name: "Ann" }),
    create("user", ids.bob, { name: "Bob" }),
    create("user", ids.cy, { name: "Cy" }),
    create("team", ids.acme, { name: "Acme" }),
    create("team", ids.beta, { name: "Beta" }),
    create("team", ids.gamma, { name: "Gamma" }),
    create("membership", ids.annInAcme, { teamId: ids.acme, userId: ids.ann, role: "admin" }),
    create("membership", ids.annInBeta, { teamId: ids.beta, userId: ids.ann, role: "member" }),
    create("membership", ids.bobInBeta, { teamId: ids.beta, userId: ids.bob, role: "admin" }),
    create("membership", ids.cyInAcme, { teamId: ids.acme, userId: ids.cy, role: "member" }),
    create("membership", ids.cyInGamma, { teamId: ids.gamma, userId: ids.cy, role: "admin" }),
    create("channel", ids.general, { teamId: ids.acme, name: "general" }),
    create("channel", ids.launch, { teamId: ids.beta, name: "launch" }),
    create("channel", ids.betaInternal, { teamId: ids.beta, name: "beta-internal" }),
    create("channel", ids.partners, { teamId: ids.gamma, name: "partners" }),
    create("channelLink", ids.generalInAcme, { channelId: ids.general, teamId: ids.acme }),
    create("channelLink", ids.launchInBeta, { channelId: ids.launch, teamId: ids.beta }),
    create("channelLink", ids.launchInAcme, { channelId: ids.launch, teamId: ids.acme }),
    create("channelLink", ids.betaInternalInBeta, { channelId: ids.betaInternal, teamId: ids.beta }),
    create("channelLink", ids.partnersInGamma, { channelId: ids.partners, teamId: ids.gamma }),
    create("channelLink", ids.partnersInBeta, { channelId: ids.partners, teamId: ids.beta }),
    create("message", ids.hello, { channelId: ids.general, authorId: ids.cy, body: "hello" }),
    create("message", ids.launchNote, { channelId: ids.launch, authorId: ids.bob, body: "launch on Friday" }),
    create("message", ids.secretNote, { channelId: ids.betaInternal, authorId: ids.bob, body: "beta only" }),
    create("tag", ids.acmeTag, { teamId: ids.acme, name: "urgent" }),
    create("tag", ids.betaTag, { teamId: ids.beta, name: "later" }),
    create("request", ids.acmeRequest, { teamId: ids.acme, title: "Acme brief" }),
    create("request", ids.gammaRequest, { teamId: ids.gamma, title: "Gamma brief" }),
    create("requestShare", ids.gammaRequestToBob, { requestId: ids.gammaRequest, userId: ids.bob }),
  ]);
  await env.engine.idle();
  return env.engine;
}

const names = (rows: readonly { name: string }[]) => rows.map((row) => row.name).sort();

describe("claims with values in rules", () => {
  it("compile to the token atoms the session's claim values satisfy: on the row, and on the membership rows behind a kind", () => {
    const access = compilePlan(chatSchema, chatPermissions);
    expect(access.plan.models.tag!.read.map((term) => term.atoms)).toEqual([
      [
        { type: "fkToken", kind: "team.member", column: "teamId" },
        { type: "token", kind: "claim:currentTeam", column: "teamId" },
      ],
    ]);
    const channelAtom = access.plan.models.channel!.read[0]!.atoms[0]!;
    expect(channelAtom.type).toBe("id");
    const channelKind = access.kinds.get((channelAtom as { kind: string }).kind)!;
    expect(channelKind.anchor).toMatchObject({ t: "composed", source: "channelLink", fk: "channelId", via: "teamId", inner: "team.member", claims: [{ field: "teamId", claim: "currentTeam" }] });
    // The team switcher's rule doesn't use the claim.
    expect(access.plan.models.team!.read).toEqual([{ atoms: [{ type: "id", kind: "team.member" }], name: "team.member" }]);
  });

  it("isNot compiles to a deny of the claim token; the compiler refuses comparisons it can't route", () => {
    const rules = (read: Parameters<typeof defineModelRules<typeof chatSchema, "tag">>[2]["read"]) =>
      compilePlan(chatSchema, definePermissions(chatSchema, [...chatRules.filter((set) => set.model !== "tag"), defineModelRules(chatSchema, "tag", { read })]));
    expect(rules((tag, $) => $.and(memberOfAnyTeam(tag.team), tag.teamId.isNot($.claim(currentTeamClaim)))).plan.models.tag!.read[0]!.atoms).toContainEqual({
      type: "deny",
      token: { type: "token", kind: "claim:currentTeam", column: "teamId" },
    });
    // A claim alone grants: any session claiming the team reads its tags. Allowed, and documented.
    expect(rules((tag, $) => tag.teamId.is($.claim(currentTeamClaim))).plan.models.tag!.read).toEqual([{ atoms: [{ type: "token", kind: "claim:currentTeam", column: "teamId" }] }]);
    expect(() => rules((tag, $) => $.and($.canRead(tag.team), tag.team.name.is($.claim(regionClaim))))).toThrow(AccessCompileError);
    expect(() => rules((tag, $) => $.and(memberOfAnyTeam(tag.team), $.viewer.row.name.is($.claim(regionClaim))))).toThrow(/compare viewer fields to literals only/);
    expect(() => rules((_tag, $) => $.claim(currentTeamClaim) as never)).toThrow(/isn't a condition by itself/);
    expect(() => rules((tag, $) => tag.name.is($.claim(staffClaim) as never))).toThrow(/is yes or no/);
    expect(() => rules((tag) => tag.teamId.is(currentTeamClaim as never))).toThrow(/read through \$/);
    expect(() => rules((tag, $) => tag.team.memberships.some((membership) => $.and(membership.userId.is($.viewer.id), membership.teamId.isNot($.claim(currentTeamClaim)))))).toThrow(
      /can only be required to equal a claim/,
    );
  });

  it("are typed: a yes-or-no claim is a condition, the others values for text fields; sessions set each claim's own kind", () => {
    defineModelRules(chatSchema, "tag", {
      read: (tag, $) => {
        // @ts-expect-error a yes-or-no claim is a condition, not a value.
        tag.teamId.is($.claim(staffClaim));
        // @ts-expect-error a claim is read through $.claim.
        tag.teamId.is(currentTeamClaim);
        tag.name.is($.claim(regionClaim));
        tag.team.id.is($.claim(currentTeamClaim));
        return $.and($.claim(staffClaim), tag.teamId.is($.claim(currentTeamClaim)));
      },
    });
    // @ts-expect-error staff is yes or no.
    staffClaim("yes");
    // @ts-expect-error currentTeam holds a UUID, or null.
    currentTeamClaim(true);
    const session = createSession(ids.ann, { claims: [currentTeamClaim(ids.acme), staffClaim(true)] });
    expect(session.claims).toEqual({ currentTeam: ids.acme, staff: true });
  });

  it("sessions are checked: each claim's kind and value, and against the claims the rules read", () => {
    expect(() => createSession(ids.ann, { claims: [currentTeamClaim("not-a-uuid")] })).toThrow(/a UUID, or null/);
    expect(() => createSession(ids.ann, { claims: [currentTeamClaim("")] })).toThrow(/a UUID, or null/);
    expect(() => createSession(ids.ann, { claims: [staffClaim(true), staffClaim(false)] })).toThrow(/twice/);
    expect(() => createSession(ids.ann, { claims: [currentTeamClaim as never] })).toThrow(/the claim "currentTeam" itself/);
    expect(createSession(ids.ann, { claims: [currentTeamClaim(null), staffClaim(false)] }).claims).toEqual({});
    // A claim of a name the rules read, but of another kind, is refused.
    expect(() => resolveSession({ viewer: ids.ann, claims: [declareClaim("currentTeam")(true)] }, { anonymous: false, readOnly: false, claims: chatPermissions.claims })).toThrow(
      /the rules read a uuid claim/,
    );
    expect([...chatPermissions.claims]).toEqual([["currentTeam", "uuid"]]);
  });

  it("travel in sync tokens", async () => {
    const secret = "a-sync-token-secret-of-at-least-32-characters";
    const session = createSession(ids.ann, { claims: [currentTeamClaim(ids.acme), staffClaim(true)] });
    const { token } = await mintSyncToken(session, { secret });
    expect((await verifySyncToken(token, secret))!.session.claims).toEqual({ currentTeam: ids.acme, staff: true });
  });
});

describePg("claims with values: one team per host", () => {
  it("narrow what a session reads to the claimed team, including shared channels and teammates; other rules ignore the claim", async () => {
    const engine = await chat();
    const acmeHost = await connectClient(engine, { viewer: ids.ann, claims: [currentTeamClaim(ids.acme)] });
    const db = acmeHost.db;
    expect(names(db.team.all)).toEqual(["Acme", "Beta"]);
    expect(names(db.tag.all)).toEqual(["urgent"]);
    // Acme's channel and Beta's channel shared with Acme; not Beta's own channel, nor Gamma's channel shared with Beta.
    expect(names(db.channel.all)).toEqual(["general", "launch"]);
    expect(db.message.all.map((row) => row.body).sort()).toEqual(["hello", "launch on Friday"]);
    // People of Acme, and Ann herself; not Bob, who is only in Beta.
    expect(names(db.user.all)).toEqual(["Ann", "Cy"]);
    expect(db.request.all.map((row) => row.title)).toEqual(["Acme brief"]);
    expect(db.$session.claim(currentTeamClaim)).toBe(ids.acme);
    expect(db.$session.claim(staffClaim)).toBe(false);
    expect(db.$session.claim(regionClaim)).toBeNull();

    const betaHost = await connectClient(engine, { viewer: ids.ann, claims: [currentTeamClaim(ids.beta)] });
    expect(names(betaHost.db.channel.all)).toEqual(["beta-internal", "launch", "partners"]);
    expect(names(betaHost.db.tag.all)).toEqual(["later"]);
    expect(names(betaHost.db.user.all)).toEqual(["Ann", "Bob"]);

    // Without the claim, nothing narrowed by it is readable; the switcher still lists every team.
    const noTeam = await connectClient(engine, { viewer: ids.ann });
    expect(noTeam.db.tag.count).toBe(0);
    expect(noTeam.db.channel.count).toBe(0);
    expect(names(noTeam.db.team.all)).toEqual(["Acme", "Beta"]);
  });

  it("a link shared with one person of another team reaches them on any of their hosts, through a branch without the claim", async () => {
    const engine = await chat();
    const bob = await connectClient(engine, { viewer: ids.bob, claims: [currentTeamClaim(ids.beta)] });
    expect(bob.db.request.all.map((row) => row.title)).toEqual(["Gamma brief"]);
    expect(bob.db.channel.get(ids.partners)?.name).toBe("partners");
    // Cy, a member of Gamma, sees it on Gamma's host and not on Acme's.
    expect((await connectClient(engine, { viewer: ids.cy, claims: [currentTeamClaim(ids.gamma)] })).db.request.all.map((row) => row.title)).toEqual(["Gamma brief"]);
    expect((await connectClient(engine, { viewer: ids.cy, claims: [currentTeamClaim(ids.acme)] })).db.request.all.map((row) => row.title)).toEqual(["Acme brief"]);
  });

  it("a claim that changes on a live session moves its rows: the old team's leave and the new team's arrive", async () => {
    const engine = await chat();
    const client = await connectClient(engine, { viewer: ids.ann, claims: [currentTeamClaim(ids.acme)] });
    expect(names(client.db.channel.all)).toEqual(["general", "launch"]);
    await client.setSession({ claims: [currentTeamClaim(ids.beta)] });
    await until(() => client.db.channel.count === 3 && client.db.tag.count === 1 && client.db.user.count === 2);
    expect(names(client.db.channel.all)).toEqual(["beta-internal", "launch", "partners"]);
    expect(names(client.db.tag.all)).toEqual(["later"]);
    expect(names(client.db.user.all)).toEqual(["Ann", "Bob"]);
    expect(client.db.message.get(ids.hello)).toBeUndefined();
    expect(client.db.$session.claim(currentTeamClaim)).toBe(ids.beta);
    await client.setSession({ claims: [currentTeamClaim(ids.acme)] });
    await until(() => client.db.channel.count === 2 && client.db.tag.count === 1 && client.db.tag.get(ids.acmeTag) !== undefined);
    expect(names(client.db.channel.all)).toEqual(["general", "launch"]);
    expect(client.db.tag.get(ids.betaTag)).toBeUndefined();
  });

  it("membership changes reach only sessions claiming that team", async () => {
    const engine = await chat();
    const acmeHost = await connectClient(engine, { viewer: ids.ann, claims: [currentTeamClaim(ids.acme)] });
    const betaHost = await connectClient(engine, { viewer: ids.ann, claims: [currentTeamClaim(ids.beta)] });
    // Beta shares #beta-internal with Acme: it arrives on Ann's Acme host; her Beta host already had it.
    const link = generateId();
    await engine.systemWrite([create("channelLink", link, { channelId: ids.betaInternal, teamId: ids.acme })]);
    await engine.idle();
    await until(() => acmeHost.db.channel.get(ids.betaInternal) !== undefined && acmeHost.db.message.get(ids.secretNote) !== undefined);
    expect(acmeHost.db.message.get(ids.secretNote)?.body).toBe("beta only");
    expect(betaHost.db.channel.count).toBe(3);
    // Gamma shares #partners with Acme too: Ann's Acme host gets it.
    await engine.systemWrite([create("channelLink", generateId(), { channelId: ids.partners, teamId: ids.acme })]);
    await engine.idle();
    await until(() => acmeHost.db.channel.get(ids.partners) !== undefined);
    // Unsharing #partners from Beta takes it from the Beta host only.
    await engine.systemWrite([{ type: "delete", model: "channelLink", id: ids.partnersInBeta }]);
    await engine.idle();
    await until(() => betaHost.db.channel.get(ids.partners) === undefined);
    expect(acmeHost.db.channel.get(ids.partners)?.name).toBe("partners");
    // Ann leaves Acme: her Acme host loses Acme's rows; the Beta host keeps its own.
    await engine.systemWrite([{ type: "delete", model: "membership", id: ids.annInAcme }]);
    await engine.idle();
    await until(() => acmeHost.db.channel.count === 0);
    expect(acmeHost.db.tag.count).toBe(0);
    expect(names(betaHost.db.channel.all)).toEqual(["beta-internal", "launch"]);
  });

  it("writes go through the same rules: another team's rows and an enforced claim refuse", async () => {
    const engine = await chat();
    const session = createSession(ids.ann, { claims: [currentTeamClaim(ids.acme)] });
    const write = async (operations: WireTransaction["operations"]) =>
      engine.mutate({ session, clientId: "acme-host" }, { clientId: "acme-host", clientTransactionId: generateId(), operations });
    expect((await write([create("tag", generateId(), { teamId: ids.acme, name: "new" })])).ok).toBe(true);
    const otherTeam = await write([create("tag", generateId(), { teamId: ids.beta, name: "new" })]);
    expect(otherTeam).toMatchObject({ ok: false, rejection: { code: "Forbidden" } });
    // Ann is admin of Acme, so she may share Acme's channel; she's no admin of Beta, so not Beta's.
    expect((await write([create("channelLink", generateId(), { channelId: ids.general, teamId: ids.beta })])).ok).toBe(true);
    expect(await write([create("channelLink", generateId(), { channelId: ids.launch, teamId: ids.gamma })])).toMatchObject({ ok: false });
  });
});

describePg("claims with values over HTTP and WebSockets", () => {
  it("the session callback sets the claim from the host and checks membership; a live socket follows a changed claim", async () => {
    const engine: SyncEngine = await chat();
    /** Which team each signed-in token's host is about (an app reads it from the host name or the route). */
    const hostTeam = new Map<string, string>([[ids.ann, ids.acme]]);
    /** The app's own membership lookup. */
    const teamsOf = new Map<string, string[]>([[ids.ann, [ids.acme, ids.beta]]]);
    const sync = createSyncServer(engine, {
      session: (incoming) => {
        const viewer = requestToken(incoming);
        if (!viewer) return null;
        const teamId = hostTeam.get(viewer) ?? null;
        // The claim is whatever this returns, so check it: only one of the viewer's own teams.
        return { viewer, claims: [currentTeamClaim(teamId !== null && teamsOf.get(viewer)?.includes(teamId) ? teamId : null)] };
      },
      tokens: { secret: "a-sync-token-secret-of-at-least-32-characters", ttlSeconds: 1 },
    });
    const server: Server = createServer();
    sync.attach(server);
    await new Promise<void>((resolve) => server.listen(0, resolve));
    cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
    cleanups.push(() => sync.close());
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/sync`;
    const db = createDatabaseClient({ schema: chatSchema, url, live: true, token: () => ids.ann, reconnect: { minDelayMs: 20, maxDelayMs: 100 } });
    cleanups.push(() => db.$close());
    await db.$ready();
    await until(() => db.$status === "online" && db.channel.count === 2);
    expect(db.$session.claim(currentTeamClaim)).toBe(ids.acme);
    expect(names(db.channel.all)).toEqual(["general", "launch"]);

    hostTeam.set(ids.ann, ids.beta);
    await until(() => db.channel.get(ids.betaInternal) !== undefined && db.channel.get(ids.partners) !== undefined && db.channel.get(ids.general) === undefined && db.tag.count === 1);
    expect(db.$session.claim(currentTeamClaim)).toBe(ids.beta);
    expect(names(db.channel.all)).toEqual(["beta-internal", "launch", "partners"]);
    expect(names(db.tag.all)).toEqual(["later"]);
  });

  it("pulls without a socket follow a changed claim and memberships behind it", async () => {
    const engine: SyncEngine = await chat();
    let currentTeam = ids.acme;
    const sync = createSyncServer(engine, { session: (incoming) => ({ viewer: requestToken(incoming)!, claims: [currentTeamClaim(currentTeam)] }) });
    const server: Server = createServer();
    sync.attach(server);
    await new Promise<void>((resolve) => server.listen(0, resolve));
    cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
    cleanups.push(() => sync.close());
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/sync`;
    const db = createDatabaseClient({ schema: chatSchema, url, token: () => ids.ann });
    cleanups.push(() => db.$close());
    await db.$ready();
    expect(names(db.channel.all)).toEqual(["general", "launch"]);
    // Beta shares #beta-internal with Acme while the client is away: the pull brings it.
    await engine.systemWrite([create("channelLink", generateId(), { channelId: ids.betaInternal, teamId: ids.acme })]);
    await engine.idle();
    await db.$sync();
    await until(() => db.channel.count === 3);
    currentTeam = ids.beta;
    await db.$sync();
    await until(() => db.channel.get(ids.general) === undefined && db.channel.get(ids.partners) !== undefined && db.tag.get(ids.betaTag) !== undefined);
    expect(names(db.channel.all)).toEqual(["beta-internal", "launch", "partners"]);
  });
});
