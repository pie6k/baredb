import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { agencySchema, issuesSchema } from "@clientdb/fixtures";
import { model, schema, t, type ClientModelNames } from "@clientdb/schema";
import {
  AccessCompileError,
  compileAccess,
  createRules,
  defineModelRules,
  definePermissions,
  defineRule,
  MemoryData,
  Router,
  RuleInterpreter,
  type ModelPermissions,
  type PermissionHelpers,
  type RowRef,
  type Rule,
  type RuleSet,
} from "@clientdb/server";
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

  type IssuesSchema = typeof issuesSchema;
  const rules = <N extends ClientModelNames<IssuesSchema>>(model: N, permissions: ModelPermissions<IssuesSchema, N>) => defineModelRules(issuesSchema, model, permissions);
  /** Permissions over the issues schema from a list of rule sets. */
  const define = (sets: RuleSet<IssuesSchema>[]) => definePermissions(issuesSchema, sets, { strict: false });

  it("rejects rules outside the routable fragment with explanations", () => {
    const build = (sets: RuleSet<IssuesSchema>[]) => compileAccess(define(sets));
    // Intersection of two viewer paths.
    expect(() =>
      build([rules("issue", { read: (i, $) => $.and(i.assigneeId.is($.viewer.id), i.team.members.some((m) => m.userId.is($.viewer.id))) })]),
    ).toThrow(/two viewer access paths/);
    // Inequality with the viewer.
    expect(() => build([rules("issue", { read: (i, $) => i.assigneeId.isNot($.viewer.id) })])).toThrow(AccessCompileError);
    // A deny (negated membership) that applies to only some branches.
    expect(() =>
      build([rules("issue", { read: (i, $) => $.or(i.assigneeId.is($.viewer.id), $.not(i.team.members.some((m) => m.userId.is($.viewer.id)))) })]),
    ).toThrow(/whole rule/);
    // Same name for different access paths.
    expect(() =>
      build([rules("issue", { read: (i, $) => $.or($.named("x", i.assigneeId.is($.viewer.id)), $.named("x", i.team.members.some((m) => m.userId.is($.viewer.id)))) })]),
    ).toThrow(/two different access paths/);
  });

  it("combines rule sets and refuses two rule sets for one model or pieces from another schema", () => {
    const userRules = rules("user", { read: (u, $) => u.id.is($.viewer.id) });
    expect(() => definePermissions(issuesSchema, [userRules, rules("user", { read: (u, $) => u.id.is($.viewer.id) })])).toThrow(/"user" has rules in two rule sets/);
    const otherSchema = schema({ user: model("user", { id: t.id() }), team: model("team", { id: t.id() }) }, () => [], { viewer: "user" });
    const otherTeam = defineModelRules(otherSchema, "team", { read: (_team, $) => $.authenticated });
    // @ts-expect-error a rule set from another schema
    expect(() => definePermissions(issuesSchema, [userRules, otherTeam])).toThrow(/"team" were built from a different schema/);
    const otherMember = defineRule(otherSchema, "team", (_team, $) => $.authenticated);
    // Structurally compatible rows type-check; the schema check happens when the rule runs.
    expect(() => define([rules("team", { read: (team) => otherMember(team) })])).toThrow(/called with a row from a different schema/);
    expect(Object.keys(definePermissions(issuesSchema, [userRules], { strict: false }).read)).toEqual(["user"]);
  });

  it("points the removed APIs to the new ones", () => {
    // @ts-expect-error removed in 0.5.0
    expect(() => createRules(issuesSchema)).toThrow(/createRules was removed in 0.5.0.*defineModelRules\(schema, "todo".*defineRule.*definePermissions\(schema/);
    const userRules = rules("user", { read: (u, $) => u.id.is($.viewer.id) });
    // @ts-expect-error the old signature, without the schema
    expect(() => definePermissions([userRules])).toThrow(/definePermissions takes the schema first: definePermissions\(schema, \[todoRules, …\]\)/);
    // @ts-expect-error the old rules(model, …), without the schema
    expect(() => defineModelRules("user", { read: () => true })).toThrow(/defineModelRules takes the schema first/);
    // @ts-expect-error the old spelling
    expect(() => defineModelRules(issuesSchema, "team", "server-only")).toThrow(/mark the model `serverOnly: true`/);
  });

  it("takes a module of rule sets, uses the schema's viewer, and is strict outside production", () => {
    const userRules = rules("user", { read: (u, $) => u.id.is($.viewer.id) });
    const isUser = defineRule(issuesSchema, "user", (user, $) => user.id.is($.viewer.id));
    // A barrel module: other exports (conditions, helpers) are ignored.
    const module = { isUser, userRules };
    expect(() => definePermissions(issuesSchema, module)).toThrow(
      /no rules for team, teamMember, issue, comment\. Add defineModelRules\(schema, "team", \{ read: … \}\) to sync it, or mark it `serverOnly: true`/,
    );
    const permissions = definePermissions(issuesSchema, module, { strict: false });
    expect(permissions.viewerModel).toBe("user");
    expect(Object.keys(permissions.read)).toEqual(["user"]);
    const agencyMember = defineModelRules(agencySchema, "member", { read: (member, $) => member.id.is($.viewer.id) });
    expect(definePermissions(agencySchema, [agencyMember], { strict: false }).viewerModel).toBe("member");
    const noUser = schema({ team: model("team", { id: t.id() }) });
    expect(noUser.viewer).toBeNull();
    expect(() => defineModelRules(noUser, "team", { read: () => true })).toThrow(/has no viewer model/);
    expect(() => definePermissions(noUser, [])).toThrow(/has no viewer model/);
  });

  it("checks explicit group names and the row a condition is called with", () => {
    expect(() => define([rules("user", { read: (_user, $) => $.group("auditors") })])).toThrow(/unknown explicit group "auditors"/);
    const isMember = defineRule(issuesSchema, "team", (team, $) => team.members.some((m) => m.userId.is($.viewer.id)));
    // @ts-expect-error an issue row isn't a team row
    expect(() => define([rules("issue", { read: (issue) => isMember(issue) })])).toThrow(/expects a "team" row, got a "issue" row/);
  });

  it("serverOnly models need no rules, take none, and rules can still read them", () => {
    const user = model("user", { id: t.id(), name: t.string() });
    const team = model("team", { id: t.id(), name: t.string() });
    const membership = model("membership", { id: t.id(), userId: t.uuid(), teamId: t.uuid() }, { serverOnly: true });
    const s = schema({ user, team, membership }, (r) => [
      r.belongsTo(membership, "userId", user, { as: "user", inverse: "memberships" }),
      r.belongsTo(membership, "teamId", team, { as: "team", inverse: "memberships" }),
    ]);
    const permissions = definePermissions(s, [
      defineModelRules(s, "user", { read: (u, $) => u.id.is($.viewer.id) }),
      defineModelRules(s, "team", { read: (t, $) => t.memberships.some((m) => m.userId.is($.viewer.id)) }),
    ]);
    expect(Object.keys(permissions.read).sort()).toEqual(["team", "user"]);
    // @ts-expect-error serverOnly models take no rules
    expect(() => defineModelRules(s, "membership", { read: (_row, $) => $.authenticated })).toThrow(/serverOnly in the schema/);
  });

  it("gives owned children without a read rule their owner's read access, set-based", () => {
    const base = [
      rules("user", { read: (u, $) => u.id.is($.viewer.id) }),
      rules("team", { read: (t, $) => t.members.some((m) => m.userId.is($.viewer.id)) }),
      rules("teamMember", { read: (m) => m.team.canRead() }),
    ];
    // comment has no rule set at all: strict mode doesn't ask for one once issue is readable.
    const withIssue = definePermissions(issuesSchema, [...base, rules("issue", { read: (i) => i.team.canRead() })]);
    expect(withIssue.read.comment).toEqual({ t: "canRead", rels: ["issue"], except: [] });
    expect(withIssue.rule("comment", "create")).toBeNull();
    expect(compileAccess(withIssue).inherit.comment).toEqual({ parent: "issue", fk: "issueId" });
    // A rule set without `read` gets the default too; an explicit read rule wins.
    const anyIssue = rules("issue", { read: (_issue, $) => $.authenticated });
    expect(definePermissions(issuesSchema, [...base, anyIssue, rules("comment", { create: { when: (_comment, $) => $.authenticated } })]).read.comment).toMatchObject({ t: "canRead" });
    expect(definePermissions(issuesSchema, [...base, anyIssue, rules("comment", { read: () => false })]).read.comment).toEqual({ t: "false" });
    // No default while the owner itself isn't readable.
    expect(() => definePermissions(issuesSchema, base)).toThrow(/no rules for issue, comment/);
  });

  it("defineRule needs no name: unnamed conditions get a derived group id, named ones the given id", () => {
    const memberCondition = (team: RowRef<IssuesSchema, "team">, $: PermissionHelpers<IssuesSchema>) => team.members.some((m) => m.userId.is($.viewer.id));
    const unnamed = defineRule(issuesSchema, "team", memberCondition);
    const named = defineRule(issuesSchema, "team", memberCondition, { name: "team.member" });
    const kinds = (isMember: typeof unnamed) => [...compileAccess(define([rules("team", { read: (team) => isMember(team) })])).kinds.keys()];
    expect(kinds(unnamed)).toEqual(["team.members"]);
    expect(kinds(named)).toEqual(["team.member"]);
  });

  it("$.anyOf labels branches: explain shows them, canRead({ except }) drops them, and they never name a group", async () => {
    const permissions = define([
      rules("user", { read: (u, $) => u.id.is($.viewer.id) }),
      rules("team", {
        read: (team, $) => {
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
        read: (issue, $) => {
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
    const build = (read: Rule<IssuesSchema, "issue">) => define([rules("issue", { read })]);
    const implicit = /read rule of "issue" has no viewer condition .*every signed-in user could read it.*and\(authenticated, …\)/;
    expect(() => compileAccess(build((i, $) => $.not(i.hidden)))).toThrow(implicit);
    expect(() => compileAccess(build((i) => i.title.is("x")))).toThrow(implicit);
    expect(() => compileAccess(build(() => true))).toThrow(implicit);
    // One open branch is enough to leak.
    expect(() => compileAccess(build((i, $) => $.or(i.assigneeId.is($.viewer.id), $.not(i.hidden))))).toThrow(implicit);
    expect(() => compileAccess(build((_i, $) => $.not($.authenticated)))).toThrow(/not\(authenticated\) is not supported/);

    const permissions = define([rules("issue", { read: (i, $) => $.and($.authenticated, $.not(i.hidden)) }), rules("user", { read: (_user, $) => $.authenticated })]);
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
