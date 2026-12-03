import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { agencySchema, issuesSchema } from "@clientdb/fixtures";
import { createSchema, declareClaim, model, t, type ClientModelNames } from "@clientdb/schema";
import {
  AccessCompileError,
  compileAccess,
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
      ["member.guest", "org.guest", "project.team", "public", "task.lead", "task.team", "task.watcher", "team.member", "user[viewer.status=\"active\"]", "ws.admin", "ws.staff"].sort(),
    );
    expect(plan.kinds.get("team.member")!.anchor).toMatchObject({ t: "members", anchorModel: "team", source: "teamMembership", viewerField: "memberId" });
    expect(plan.kinds.get("task.lead")!.anchor).toEqual({ t: "explicit", name: "task.lead" });
    expect(plan.membershipSources.map((s) => s.model).sort()).toEqual(["member", "taskWatcher", "teamMembership"]);
    expect([...plan.viewerFields].sort()).toEqual(["role", "status"]);
    expect(plan.usesPublic).toBe(true);
  });

  it("detects models whose read rule is exactly $.canRead(parent) for set-based re-tagging", () => {
    expect(plan.inherit).toEqual({ attachment: { parent: "comment", fk: "commentId" }, teamMembership: { parent: "team", fk: "teamId" } });
  });

  it("drops routes subsumed by broader ones", () => {
    const taskRoutes = plan.routes.task!.filter((r) => r.kind === "team.member");
    expect(taskRoutes).toHaveLength(1);
  });

  it("explains the plan", () => {
    const text = plan.explain();
    expect(text).toContain("task  →  task.lead(id)  if sensitivity=\"restricted\"");
    expect(text).toContain("teamMembership.{memberId,teamId} → G actions for viewer memberId");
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
    // One name for different access paths: one group per path, numbered in the order of their structures.
    const both = build([rules("issue", { read: (i, $) => $.or($.named("x", i.assigneeId.is($.viewer.id)), $.named("x", i.team.members.some((m) => m.userId.is($.viewer.id)))) })]);
    expect([...both.kinds.keys()].sort()).toEqual(["x#1", "x#2"]);
    expect(both.routes.issue!.map((route) => route.kind).sort()).toEqual(["x#1", "x#2"]);
  });

  it("combines rule sets and refuses two rule sets for one model or pieces from another schema", () => {
    const userRules = rules("user", { read: (u, $) => u.id.is($.viewer.id) });
    expect(() => definePermissions(issuesSchema, [userRules, rules("user", { read: (u, $) => u.id.is($.viewer.id) })])).toThrow(/"user" has rules in two rule sets/);
    const otherSchema = createSchema({ user: model({}), team: model({}) }, { viewer: "user" });
    const otherTeam = defineModelRules(otherSchema, "team", { read: (_team, $) => $.authenticated });
    // @ts-expect-error a rule set from another schema
    expect(() => definePermissions(issuesSchema, [userRules, otherTeam])).toThrow(/"team" were built from a different schema/);
    const otherMember = defineRule(otherSchema, "team", (_team, $) => $.authenticated);
    // Structurally compatible rows type-check; the schema check happens when the rule runs.
    expect(() => define([rules("team", { read: (team) => otherMember(team) })])).toThrow(/called with a row from a different schema/);
    expect(Object.keys(definePermissions(issuesSchema, [userRules], { strict: false }).read)).toEqual(["user"]);
  });

  it("points the old call shapes to the current ones", () => {
    const userRules = rules("user", { read: (u, $) => u.id.is($.viewer.id) });
    // @ts-expect-error the old signature, without the schema
    expect(() => definePermissions([userRules])).toThrow(/definePermissions takes the schema first: definePermissions\(schema, \[todoRules, …\]\)/);
    // @ts-expect-error the old rules(model, …), without the schema
    expect(() => defineModelRules("user", { read: () => true })).toThrow(/defineModelRules takes the schema first/);
  });

  it("checks query rules against the schema", () => {
    const read = () => true;
    const queried = define([rules("issue", { read, query: { fields: { title: ["is", "contains", "startsWith"], hidden: ["is"], updatedAt: ["gte"] }, maxLimit: 50 } })]);
    expect(queried.query("issue")).toEqual({ fields: { title: ["is", "contains", "startsWith"], hidden: ["is"], updatedAt: ["gte"] }, maxLimit: 50 });
    expect(queried.query("team")).toBeNull();
    expect(define([rules("issue", { read })]).fingerprint).not.toBe(queried.fingerprint);
    // @ts-expect-error unknown field
    expect(() => define([rules("issue", { read, query: { fields: { summary: ["is"] }, maxLimit: 10 } })])).toThrow(/unknown field "summary"/);
    // @ts-expect-error text operators only on text
    expect(() => define([rules("issue", { read, query: { fields: { hidden: ["contains"] }, maxLimit: 10 } })])).toThrow(/"hidden" \(boolean\) doesn't support "contains"/);
    expect(() => define([rules("issue", { read, query: { fields: {}, maxLimit: 0 } })])).toThrow(/maxLimit must be a positive integer/);
  });

  it("takes a module of rule sets, uses the schema's viewer, and is strict outside production", () => {
    const userRules = rules("user", { read: (u, $) => u.id.is($.viewer.id) });
    const isUser = defineRule(issuesSchema, "user", (user, $) => user.id.is($.viewer.id));
    // A barrel module: other exports (conditions, helpers) are ignored.
    const module = { isUser, userRules };
    expect(() => definePermissions(issuesSchema, module)).toThrow(
      /no read rule for team, teamMember, issue, comment\. Add defineModelRules\(schema, "team", \{ read: … \}\) to sync it \(`read: \(row, \$\) => \$\.canRead\(row\.parent\)` to make it readable whenever its parent is\), or mark it `serverOnly: true`/,
    );
    const permissions = definePermissions(issuesSchema, module, { strict: false });
    expect(permissions.viewerModel).toBe("user");
    expect(Object.keys(permissions.read)).toEqual(["user"]);
    const agencyMember = defineModelRules(agencySchema, "member", { read: (member, $) => member.id.is($.viewer.id) });
    expect(definePermissions(agencySchema, [agencyMember], { strict: false }).viewerModel).toBe("member");
    const noUser = createSchema({ team: model({}) });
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
    const user = model({ name: t.string() });
    const team = model({ name: t.string() });
    const membership = model(
      {
        user: t.belongsTo("user", { inverse: "memberships" }),
        team: t.belongsTo("team", { inverse: "memberships" }),
      },
      { serverOnly: true },
    );
    const s = createSchema({ user, team, membership });
    const permissions = definePermissions(s, [
      defineModelRules(s, "user", { read: (u, $) => u.id.is($.viewer.id) }),
      defineModelRules(s, "team", { read: (t, $) => t.memberships.some((m) => m.userId.is($.viewer.id)) }),
    ]);
    expect(Object.keys(permissions.read).sort()).toEqual(["team", "user"]);
    // @ts-expect-error serverOnly models take no rules
    expect(() => defineModelRules(s, "membership", { read: (_row, $) => $.authenticated })).toThrow(/serverOnly in the schema/);
  });

  it("compiles a read rule that is exactly $.canRead(parent) to its parent's groups, set-based, and never grants reads implicitly", () => {
    const base = [
      rules("user", { read: (u, $) => u.id.is($.viewer.id) }),
      rules("team", { read: (t, $) => t.members.some((m) => m.userId.is($.viewer.id)) }),
      rules("teamMember", { read: (m, $) => $.canRead(m.team) }),
      rules("issue", { read: (i, $) => $.canRead(i.team) }),
    ];
    // comment cascades from issue, yet without a read rule strict mode refuses it.
    expect(() => definePermissions(issuesSchema, base)).toThrow(/no read rule for comment/);
    expect(() => definePermissions(issuesSchema, [...base, rules("comment", { create: { when: (comment, $) => $.canRead(comment.issue) } })])).toThrow(/no read rule for comment/);
    const withComment = definePermissions(issuesSchema, [...base, rules("comment", { read: (comment, $) => $.canRead(comment.issue), create: { when: (comment, $) => $.canRead(comment.issue) } })]);
    expect(withComment.read.comment).toEqual({ t: "canRead", rels: ["issue"] });
    expect(withComment.rule("comment", "create")).toEqual({ t: "canRead", rels: ["issue"] });
    const plan = compileAccess(withComment);
    expect(plan.inherit).toEqual({ teamMember: { parent: "team", fk: "teamId" }, issue: { parent: "team", fk: "teamId" }, comment: { parent: "issue", fk: "issueId" } });
    // Anything more than exactly $.canRead(parent) is routed by the row's own rules.
    const anyIssue = rules("issue", { read: (_issue, $) => $.authenticated });
    const filtered = definePermissions(issuesSchema, [...base.slice(0, 3), anyIssue, rules("comment", { read: (comment, $) => $.and($.canRead(comment.issue), comment.body.is("public")) })]);
    expect(compileAccess(filtered).inherit.comment).toBeUndefined();
    // @ts-expect-error except was removed: a parent's read rule is used whole
    expect(() => definePermissions(issuesSchema, [...base, rules("comment", { read: (comment, $) => $.canRead(comment.issue, { except: ["x"] }) })])).toThrow(/except.*removed.*Write the branches you allow explicitly/);
  });

  it("$.canRead takes rows of the rule only", () => {
    expect(() => definePermissions(issuesSchema, [rules("user", { read: (_u, $) => $.canRead({} as never) })], { strict: false })).toThrow("$.canRead takes a row from a rule, like $.canRead(comment.todo)");
    expect(() => definePermissions(issuesSchema, [rules("user", { read: (_u, $) => $.canRead($.viewer.row) })], { strict: false })).toThrow(/not \$\.viewer\.row/);
    // @ts-expect-error the method form is gone: $.canRead(member.team)
    expect(() => definePermissions(issuesSchema, [rules("teamMember", { read: (member) => member.team.canRead() })], { strict: false })).toThrow();
    // @ts-expect-error $.canRead takes a row, not a field
    expect(() => definePermissions(issuesSchema, [rules("teamMember", { read: (member, $) => $.canRead(member.teamId) })], { strict: false })).toThrow();
  });

  it("defineRule needs no name: unnamed conditions get a derived group id, named ones the given id", () => {
    const memberCondition = (team: RowRef<IssuesSchema, "team">, $: PermissionHelpers<IssuesSchema>) => team.members.some((m) => m.userId.is($.viewer.id));
    const unnamed = defineRule(issuesSchema, "team", memberCondition);
    const named = defineRule(issuesSchema, "team", memberCondition, { name: "team.member" });
    const kinds = (isMember: typeof unnamed) => [...compileAccess(define([rules("team", { read: (team) => isMember(team) })])).kinds.keys()];
    expect(kinds(unnamed)).toEqual(["team.members"]);
    expect(kinds(named)).toEqual(["team.member"]);
  });

  it("$.anyOf labels branches: explain shows them, and they never name a group", async () => {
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
        read: (member, $) => {
          return member.team.members.some((m) => m.userId.is($.viewer.id));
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
    const rowGroups = (await router.route("issue", visible)).groups;
    expect(rowGroups).toHaveLength(1);
    expect((await router.viewerGroups("alice")).some((g) => rowGroups.includes(g))).toBe(true);
    expect((await router.viewerGroups(null)).some((g) => rowGroups.includes(g))).toBe(false);
    expect(await oracle.canRead("issue", visible, { id: "alice" })).toBe(true);
    expect(await oracle.canRead("issue", visible, { id: null })).toBe(false);
    expect((await router.route("issue", { ...visible, hidden: true })).groups).toEqual([]);
  });

  it("routes claims through one global group per claim, in $.anyOf, $.or and $.and", async () => {
    const $staff = declareClaim("staff");
    const permissions = define([
      rules("user", { read: (user, $) => $.or(user.id.is($.viewer.id), $staff) }),
      rules("team", {
        read: (team, $) => {
          return $.anyOf({ member: team.members.some((member) => member.userId.is($.viewer.id)), staff: $staff });
        },
      }),
      rules("teamMember", { read: (member, $) => member.team.members.some((m) => m.userId.is($.viewer.id)) }),
      rules("issue", { read: (issue, $) => $.or(issue.team.members.some((m) => m.userId.is($.viewer.id)), $.and($staff, $.not(issue.hidden))) }),
    ]);
    const plan = compileAccess(permissions);
    expect(plan.kinds.get("claim:staff")?.anchor).toEqual({ t: "claim", name: "staff" });
    expect([...plan.kinds.keys()].filter((kind) => kind.startsWith("claim:"))).toEqual(["claim:staff"]);
    expect(plan.explain()).toContain("claim:staff");

    const db = new MemoryData();
    const team = { id: "t1", name: "Ops" };
    const open = { id: "i1", teamId: "t1", title: "a", hidden: false, assigneeId: null, updatedAt: 0, archivedAt: null, archivedBy: null };
    const hidden = { ...open, id: "i2", hidden: true };
    db.put("user", { id: "alice", name: "Alice" });
    db.put("team", team);
    const router = new Router(permissions, plan, db);
    expect((await router.route("team", team)).groups).toContain("claim:staff|*");
    expect((await router.route("issue", open)).groups).toContain("claim:staff|*");
    expect((await router.route("issue", hidden)).groups).not.toContain("claim:staff|*");
    expect((await router.route("teamMember", { id: "m1", teamId: "t1", userId: "bob", role: "member" })).groups).not.toContain("claim:staff|*");
    // Claim groups belong to the session, never to the viewer's recorded groups.
    expect(await router.viewerGroups("alice")).not.toContain("claim:staff|*");

    const interpreter = new RuleInterpreter(permissions, db);
    const staff = { id: "alice", claims: new Set(["staff"]) };
    expect(await interpreter.canRead("issue", open, staff)).toBe(true);
    expect(await interpreter.canRead("issue", hidden, staff)).toBe(false);
    expect(await interpreter.canRead("issue", open, { id: "alice" })).toBe(false);
    expect(await interpreter.canRead("user", { id: "bob", name: "Bob" }, staff)).toBe(true);
  });

  it("refuses claims that are negated or combined with conditions on the viewer", () => {
    const $staff = declareClaim("staff");
    expect(() => compileAccess(define([rules("issue", { read: (issue, $) => $.and($.authenticated, $.not($staff), $.not(issue.hidden)) })]))).toThrow(/can't require a claim to be missing/);
    expect(() => compileAccess(define([rules("issue", { read: (issue, $) => $.and($staff, $.viewer.row.name.is("Ann"), $.not(issue.hidden)) })]))).toThrow(/a claim combines only with conditions on the row/);
    expect(() => declareClaim("not a name")).toThrow();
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
            const groups = (await router.route(model, row)).groups;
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
