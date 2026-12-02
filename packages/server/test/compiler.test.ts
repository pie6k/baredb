import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { agencySchema, issuesSchema } from "@clientdb/fixtures";
import { model, schema, t } from "@clientdb/schema";
import { AccessCompileError, compileAccess, createRules, definePermissions, MemoryData, Router, RuleInterpreter, type RowRef, type Rule, type RuleSet } from "@clientdb/server";
import { agencyPermissions } from "./agency";
import { buildWorld, worldShape } from "./world";

describe("access compiler", () => {
  const plan = compileAccess(agencyPermissions);

  it("derives the expected group kinds for the agency domain", () => {
    expect([...plan.kinds.keys()].sort()).toEqual(
      ["org.guest", "public", "task.watcher", "team.lead", "team.member", "user[viewer.status=\"active\"]", "ws.admin", "ws.staff"].sort(),
    );
    expect(plan.kinds.get("team.lead")!.anchor).toMatchObject({ t: "members", anchorModel: "team", source: "teamMembership", viewerField: "memberId" });
    expect(plan.membershipSources.map((s) => s.model).sort()).toEqual(["member", "taskWatcher", "teamMembership"]);
    expect([...plan.viewerFields].sort()).toEqual(["role", "status"]);
    expect(plan.usesPublic).toBe(true);
  });

  it("detects pure-inherit owned models for set-based re-tagging", () => {
    expect(plan.inherit).toEqual({ attachment: { parent: "comment", fk: "commentId" }, teamMembership: { parent: "team", fk: "teamId" } });
  });

  it("drops routes subsumed by broader ones", () => {
    const taskRoutes = plan.routes.task!.filter((r) => r.kind === "team.member");
    expect(taskRoutes).toHaveLength(1);
  });

  it("explains the plan", () => {
    const text = plan.explain();
    expect(text).toContain("task  →  team.lead(project.team)  if sensitivity=\"restricted\"");
    expect(text).toContain("teamMembership.{memberId,teamId,role} → G actions for viewer memberId");
    expect(text).toMatchSnapshot();
  });

  /** Permissions over the issues schema from a list of rule sets. */
  const define = (sets: (helpers: ReturnType<typeof createRules<typeof issuesSchema, "user">>) => RuleSet<typeof issuesSchema>[]) => {
    const created = createRules(issuesSchema, { viewer: "user" });
    return definePermissions(sets(created), { strict: false });
  };

  it("rejects rules outside the routable fragment with explanations", () => {
    const build = (sets: Parameters<typeof define>[0]) => compileAccess(define(sets));
    // Intersection of two viewer paths.
    expect(() =>
      build(({ $, rules }) => [
        rules("issue", { read: (i) => $.and(i.assigneeId.is($.viewer.id), i.team.members.some((m) => m.userId.is($.viewer.id))) }),
      ]),
    ).toThrow(/two viewer access paths/);
    // Inequality with the viewer.
    expect(() => build(({ $, rules }) => [rules("issue", { read: (i) => i.assigneeId.isNot($.viewer.id) })])).toThrow(AccessCompileError);
    // A deny (negated membership) that applies to only some branches.
    expect(() =>
      build(({ $, rules }) => [rules("issue", { read: (i) => $.or(i.assigneeId.is($.viewer.id), $.not(i.team.members.some((m) => m.userId.is($.viewer.id)))) })]),
    ).toThrow(/whole rule/);
    // Same name for different access paths.
    expect(() =>
      build(({ $, rules }) => [
        rules("issue", { read: (i) => $.or($.named("x", i.assigneeId.is($.viewer.id)), $.named("x", i.team.members.some((m) => m.userId.is($.viewer.id)))) }),
      ]),
    ).toThrow(/two different access paths/);
  });

  it("combines rule sets and refuses two rule sets for one model or rules from another createRules()", () => {
    const { $, rules } = createRules(issuesSchema, { viewer: "user" });
    const other = createRules(issuesSchema, { viewer: "user" });
    const userRules = rules("user", { read: (u) => u.id.is($.viewer.id) });
    expect(() => definePermissions([userRules, rules("user", { read: (u) => u.id.is($.viewer.id) })])).toThrow(/"user" has rules in two rule sets/);
    expect(() => definePermissions([userRules, other.rules("team", { read: () => other.$.authenticated })])).toThrow(/another createRules/);
    expect(() => definePermissions([])).toThrow(/at least one rule set/);
    expect(Object.keys(definePermissions([userRules], { strict: false }).read)).toEqual(["user"]);
  });

  it("takes a module of rule sets, defaults the viewer to user, and is strict outside production", () => {
    const { $, rules } = createRules(issuesSchema);
    const userRules = rules("user", { read: (u) => u.id.is($.viewer.id) });
    // A barrel module: other exports ($, helpers) are ignored.
    const module = { $, rules, userRules };
    expect(() => definePermissions(module)).toThrow(/no rules for team, teamMember, issue, comment\. Add rules\("team", \{ read: … \}\) to sync it, or mark it `serverOnly: true`/);
    const permissions = definePermissions(module, { strict: false });
    expect(permissions.viewerModel).toBe("user");
    expect(Object.keys(permissions.read)).toEqual(["user"]);
    // The viewer model comes from the schema; an explicit one must match it.
    expect(createRules(agencySchema).$.viewer).toBeDefined();
    expect(() => createRules(agencySchema, { viewer: "clientOrg" })).toThrow(/differs from the schema's viewer model "member"/);
    const noUser = schema({ team: model("team", { id: t.id() }) });
    expect(noUser.viewer).toBeNull();
    expect(() => createRules(noUser)).toThrow(/has no viewer model/);
  });

  it("serverOnly models need no rules, take none, and rules can still read them", () => {
    const user = model("user", { id: t.id(), name: t.string() });
    const team = model("team", { id: t.id(), name: t.string() });
    const membership = model("membership", { id: t.id(), userId: t.uuid(), teamId: t.uuid() }, { serverOnly: true });
    const s = schema({ user, team, membership }, (r) => [
      r.belongsTo(membership, "userId", user, { as: "user", inverse: "memberships" }),
      r.belongsTo(membership, "teamId", team, { as: "team", inverse: "memberships" }),
    ]);
    const { $, rules } = createRules(s);
    const permissions = definePermissions([
      rules("user", { read: (u) => u.id.is($.viewer.id) }),
      rules("team", { read: (t) => t.memberships.some((m) => m.userId.is($.viewer.id)) }),
    ]);
    expect(Object.keys(permissions.read).sort()).toEqual(["team", "user"]);
    // @ts-expect-error serverOnly models take no rules
    expect(() => rules("membership", { read: () => $.authenticated })).toThrow(/serverOnly in the schema/);
    // @ts-expect-error the old spelling
    expect(() => rules("team", "server-only")).toThrow(/was removed: mark the model `serverOnly: true`/);
  });

  it("gives owned children without a read rule their owner's read access, set-based", () => {
    const { $, rules } = createRules(issuesSchema, { viewer: "user" });
    const base = [
      rules("user", { read: (u) => u.id.is($.viewer.id) }),
      rules("team", { read: (t) => t.members.some((m) => m.userId.is($.viewer.id)) }),
      rules("teamMember", { read: (m) => m.team.canRead() }),
    ];
    // comment has no rule set at all: strict mode doesn't ask for one once issue is readable.
    const withIssue = definePermissions([...base, rules("issue", { read: (i) => i.team.canRead() })]);
    expect(withIssue.read.comment).toEqual({ t: "canRead", rels: ["issue"], except: [] });
    expect(withIssue.rule("comment", "create")).toBeNull();
    expect(compileAccess(withIssue).inherit.comment).toEqual({ parent: "issue", fk: "issueId" });
    // A rule set without `read` gets the default too; an explicit read rule wins.
    expect(definePermissions([...base, rules("issue", { read: () => $.authenticated }), rules("comment", { create: { when: () => $.authenticated } })]).read.comment).toMatchObject({ t: "canRead" });
    expect(definePermissions([...base, rules("issue", { read: () => $.authenticated }), rules("comment", { read: () => false })]).read.comment).toEqual({ t: "false" });
    // No default while the owner itself isn't readable.
    expect(() => definePermissions(base)).toThrow(/no rules for issue, comment/);
  });

  it("rules.fn needs no name: unnamed conditions get a derived group id, named ones the given id", () => {
    const { $, rules } = createRules(issuesSchema, { viewer: "user" });
    const memberCondition = (team: RowRef<typeof issuesSchema, "team">) => team.members.some((m) => m.userId.is($.viewer.id));
    const unnamed = rules.fn("team", memberCondition);
    const named = rules.fn("team", memberCondition, { name: "team.member" });
    const kinds = (isMember: typeof unnamed) => [...compileAccess(definePermissions([rules("team", { read: (team) => isMember(team) })], { strict: false })).kinds.keys()];
    expect(kinds(unnamed)).toEqual(["team.members"]);
    expect(kinds(named)).toEqual(["team.member"]);
  });

  it("$.anyOf labels branches: explain shows them, canRead({ except }) drops them, and they never name a group", async () => {
    const permissions = define(({ $, rules }) => [
      rules("user", { read: (u) => u.id.is($.viewer.id) }),
      rules("team", {
        read: (team) => {
          return $.anyOf({
            member: team.members.some((m) => m.userId.is($.viewer.id)),
            author: [$.authenticated, team.name.is("open")],
          });
        },
      }),
      rules("teamMember", {
        read: (member) => {
          return member.team.canRead({ except: ["author"] });
        },
      }),
      rules("issue", {
        // The same label in another model is fine: labels are not group names.
        read: (issue) => {
          return $.anyOf({ author: issue.assigneeId.is($.viewer.id) });
        },
      }),
    ]);
    const plan = compileAccess(permissions);
    expect([...plan.kinds.keys()].sort()).toEqual(["authenticated", "team.members", "user"].sort());
    expect(plan.routes.teamMember!.map((route) => route.kind)).toEqual(["team.members"]);
    const db = new MemoryData();
    const interpreter = new RuleInterpreter(permissions, db);
    const team = { id: "t1", name: "open" };
    db.put("team", team);
    expect(await interpreter.canRead("team", team, { id: "bob" })).toBe(true);
    expect(await interpreter.canRead("teamMember", { id: "m1", teamId: "t1", userId: "x", role: "member" }, { id: "bob" })).toBe(false);
  });

  it("requires an explicit `authenticated` for read branches without a viewer condition", async () => {
    const build = (read: (helpers: ReturnType<typeof createRules<typeof issuesSchema, "user">>) => Rule<typeof issuesSchema, "issue">) =>
      define((helpers) => [helpers.rules("issue", { read: read(helpers) })]);
    const implicit = /read rule of "issue" has no viewer condition .*every signed-in user could read it.*and\(authenticated, …\)/;
    expect(() => compileAccess(build(({ $ }) => (i) => $.not(i.hidden)))).toThrow(implicit);
    expect(() => compileAccess(build(() => (i) => i.title.is("x")))).toThrow(implicit);
    expect(() => compileAccess(build(() => () => true))).toThrow(implicit);
    // One open branch is enough to leak.
    expect(() => compileAccess(build(({ $ }) => (i) => $.or(i.assigneeId.is($.viewer.id), $.not(i.hidden))))).toThrow(implicit);
    expect(() => compileAccess(build(({ $ }) => () => $.not($.authenticated)))).toThrow(/not\(authenticated\) is not supported/);

    const permissions = define(({ $, rules }) => [rules("issue", { read: (i) => $.and($.authenticated, $.not(i.hidden)) }), rules("user", { read: () => $.authenticated })]);
    const plan = compileAccess(permissions);
    expect(plan.kinds.get("authenticated")?.anchor).toEqual({ t: "authenticated" });
    expect(plan.explain()).toContain("issue  →  authenticated(*)  if hidden≠true");

    const db = new MemoryData();
    const alice = { id: "alice", name: "Alice" };
    const visible = { id: "i1", teamId: "t", title: "a", hidden: false, assigneeId: null, updatedAt: 0, archivedAt: null, archivedBy: null };
    db.put("user", alice);
    const router = new Router(permissions, plan, db);
    const oracle = new RuleInterpreter(permissions, db);
    const rowGroups = await router.rowGroups("issue", visible);
    expect(rowGroups).toHaveLength(1);
    expect((await router.viewerGroups("alice")).some((g) => rowGroups.includes(g))).toBe(true);
    expect((await router.viewerGroups(null)).some((g) => rowGroups.includes(g))).toBe(false);
    expect(await oracle.canRead("issue", visible, { id: "alice" })).toBe(true);
    expect(await oracle.canRead("issue", visible, { id: null })).toBe(false);
    expect(await router.rowGroups("issue", { ...visible, hidden: true })).toEqual([]);
  });

  it("routing ∩ membership agrees with the rule interpreter on random worlds (oracle)", async () => {
    await fc.assert(
      fc.asyncProperty(worldShape, async (shape) => {
        const world = buildWorld(shape);
        const db = new MemoryData();
        for (const [model, rows] of Object.entries(world.rows)) for (const row of rows) db.put(model, row);
        const router = new Router(agencyPermissions, plan, db);
        const oracle = new RuleInterpreter(agencyPermissions, db);
        const viewers = [...world.memberIds, null];
        const viewerGroups = new Map<string | null, Set<string>>();
        for (const viewer of viewers) viewerGroups.set(viewer, new Set(await router.viewerGroups(viewer)));
        for (const [model, rows] of Object.entries(world.rows)) {
          for (const row of rows) {
            const groups = await router.rowGroups(model, row);
            for (const viewer of viewers) {
              const routed = groups.some((g) => viewerGroups.get(viewer)!.has(g));
              const allowed = await oracle.canRead(model, row, { id: viewer });
              if (routed !== allowed) {
                throw new Error(`${model} ${JSON.stringify(row)} viewer=${viewer} routed=${routed} oracle=${allowed} groups=${groups.join(",")} viewerGroups=${[...viewerGroups.get(viewer)!].join(",")}`);
              }
            }
          }
        }
      }),
      { numRuns: 150 },
    );
  });
});
