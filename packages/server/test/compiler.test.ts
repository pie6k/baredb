import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { evaluateRows, type AccessRowSource } from "@clientdb/core";
import { agencySchema, issuesSchema } from "@clientdb/fixtures";
import { createSchema, declareClaim, model, t, type ClientModelNames } from "@clientdb/schema";
import {
  compilePlan,
  defineModelRules,
  definePermissions,
  defineRule,
  MemoryData,
  RuleInterpreter,
  viewerTokens,
  type ModelPermissions,
  type PermissionHelpers,
  type RowRef,
  type Rule,
  type RuleSet,
} from "@clientdb/server";
import { agencyPermissions } from "./agency";
import { buildWorld, worldShape } from "./world";

describe("access compiler", () => {
  const compiled = compilePlan(agencySchema, agencyPermissions);
  const atoms = (permissions: Parameters<typeof compilePlan>[1], model: string) => compilePlan(issuesSchema, permissions).plan.models[model]!.read.map((term) => term.atoms);

  it("derives the expected viewer-side kinds for the agency domain", () => {
    expect([...compiled.kinds.keys()].sort()).toEqual(
      [
        "clientOrg.guests",
        "member.guest",
        "org.guest#1",
        "org.guest#2",
        "project.team",
        "task.lead",
        "task.team",
        "task.watcher",
        "team.member",
        'viewer[viewer.status="active" ∧ viewer.role∈["owner","admin","staff"]]',
        'viewer[viewer.status="active" ∧ viewer.role∈["owner","admin"]]',
        'viewer[viewer.status="active"]',
      ].sort(),
    );
    expect(compiled.kinds.get("team.member")!.anchor).toEqual({ t: "members", source: "teamMembership", fk: "teamId", viewerField: "memberId", filter: null });
    expect(compiled.kinds.get("task.lead")!.anchor).toEqual({ t: "explicit", name: "task.lead" });
    expect(compiled.membershipSources.map((source) => source.model).sort()).toEqual(["member", "taskWatcher", "teamMembership"]);
    expect([...compiled.viewerFields].sort()).toEqual(["role", "status"]);
    expect(compiled.usesPublic).toBe(true);
  });

  it("compiles read rules that are exactly $.canRead(parent) to one edge", () => {
    expect(compiled.plan.models.attachment!.read).toEqual([{ atoms: [{ type: "edge", relation: "comment", column: "commentId", model: "comment" }] }]);
    expect(compiled.plan.models.teamMembership!.read).toEqual([{ atoms: [{ type: "edge", relation: "team", column: "teamId", model: "team" }] }]);
  });

  type IssuesSchema = typeof issuesSchema;
  const rules = <N extends ClientModelNames<IssuesSchema>>(model: N, permissions: ModelPermissions<IssuesSchema, N>) => defineModelRules(issuesSchema, model, permissions);
  /** Permissions over the issues schema from a list of rule sets. */
  const define = (sets: RuleSet<IssuesSchema>[]) => definePermissions(issuesSchema, sets, { strict: false });

  it("compiles what group routing refused: viewer paths together, inequality with the viewer, a deny in one branch", () => {
    expect(atoms(define([rules("issue", { read: (i, $) => $.and(i.assigneeId.is($.viewer.id), i.team.members.some((m) => m.userId.is($.viewer.id))) })]), "issue")).toEqual([
      [
        { type: "token", kind: "user", column: "assigneeId" },
        { type: "fkToken", kind: "team.members", column: "teamId" },
      ],
    ]);
    expect(atoms(define([rules("issue", { read: (i, $) => i.assigneeId.isNot($.viewer.id) })]), "issue")).toEqual([[{ type: "local", condition: { type: "ne", field: "assigneeId", value: { viewerId: true } } }]]);
    expect(atoms(define([rules("issue", { read: (i, $) => $.or(i.assigneeId.is($.viewer.id), $.not(i.team.members.some((m) => m.userId.is($.viewer.id)))) })]), "issue")).toEqual([
      [{ type: "token", kind: "user", column: "assigneeId" }],
      [{ type: "deny", token: { type: "fkToken", kind: "team.members", column: "teamId" } }, { type: "authenticated" }],
    ]);
    // One name for two access paths: the name labels both terms, and the membership kind takes it.
    const both = compilePlan(issuesSchema, define([rules("issue", { read: (i, $) => $.or($.named("x", i.assigneeId.is($.viewer.id)), $.named("x", i.team.members.some((m) => m.userId.is($.viewer.id)))) })]));
    expect([...both.kinds.keys()]).toEqual(["x"]);
    expect(both.plan.models.issue!.read.map((term) => term.name)).toEqual(["x", "x"]);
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

  it("compiles a read rule that is exactly $.canRead(parent) to an edge, and never grants reads implicitly", () => {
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
    expect(atoms(withComment, "comment")).toEqual([[{ type: "edge", relation: "issue", column: "issueId", model: "issue" }]]);
    // A condition next to $.canRead(parent) stays in the same term.
    const anyIssue = rules("issue", { read: (_issue, $) => $.authenticated });
    const filtered = definePermissions(issuesSchema, [...base.slice(0, 3), anyIssue, rules("comment", { read: (comment, $) => $.and($.canRead(comment.issue), comment.body.is("public")) })]);
    expect(atoms(filtered, "comment")).toEqual([
      [
        { type: "edge", relation: "issue", column: "issueId", model: "issue" },
        { type: "local", condition: { type: "eq", field: "body", value: "public" } },
      ],
    ]);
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

  it("defineRule needs no name: unnamed conditions get a derived kind id, named ones the given id", () => {
    const memberCondition = (team: RowRef<IssuesSchema, "team">, $: PermissionHelpers<IssuesSchema>) => team.members.some((m) => m.userId.is($.viewer.id));
    const unnamed = defineRule(issuesSchema, "team", memberCondition);
    const named = defineRule(issuesSchema, "team", memberCondition, { name: "team.member" });
    const kinds = (isMember: typeof unnamed) => [...compilePlan(issuesSchema, define([rules("team", { read: (team) => isMember(team) })])).kinds.keys()];
    expect(kinds(unnamed)).toEqual(["team.members"]);
    expect(kinds(named)).toEqual(["team.member"]);
  });

  it("$.anyOf labels branches: they name terms, never a viewer-side kind", async () => {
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
    const { kinds, plan } = compilePlan(issuesSchema, permissions);
    expect([...kinds.keys()]).toEqual(["team.members"]);
    expect(plan.models.team!.read.map((term) => term.name)).toEqual(["member", "author"]);
    expect(plan.models.issue!.read.map((term) => term.name)).toEqual(["author"]);
    expect(plan.models.teamMember!.read.map((term) => term.atoms)).toEqual([[{ type: "fkToken", kind: "team.members", column: "teamId" }]]);
    const db = new MemoryData();
    const interpreter = new RuleInterpreter(permissions, db);
    const team = { id: "t1", name: "open" };
    db.put("team", team);
    expect(await interpreter.canRead("team", team, { id: "bob" })).toBe(true);
    expect(await interpreter.canRead("teamMember", { id: "m1", teamId: "t1", userId: "x", role: "member" }, { id: "bob" })).toBe(false);
  });

  it("requires an explicit `authenticated` for read branches without a viewer condition", async () => {
    const build = (read: Rule<IssuesSchema, "issue">) => compilePlan(issuesSchema, define([rules("issue", { read })]));
    const implicit = /read rule of "issue" has no viewer condition .*every signed-in user could read it.*and\(authenticated, …\)/;
    expect(() => build((i, $) => $.not(i.hidden))).toThrow(implicit);
    expect(() => build((i) => i.title.is("x"))).toThrow(implicit);
    expect(() => build(() => true)).toThrow(implicit);
    // One open branch is enough to leak.
    expect(() => build((i, $) => $.or(i.assigneeId.is($.viewer.id), $.not(i.hidden)))).toThrow(implicit);
    expect(() => build((_i, $) => $.not($.authenticated))).toThrow(/\$\.not\(authenticated\) isn't supported/);

    const permissions = define([rules("issue", { read: (i, $) => $.and($.authenticated, $.not(i.hidden)) }), rules("user", { read: (_user, $) => $.authenticated })]);
    const access = compilePlan(issuesSchema, permissions);
    expect(access.plan.models.issue!.read).toEqual([{ atoms: [{ type: "authenticated" }, { type: "local", condition: { type: "ne", field: "hidden", value: true } }] }]);

    const db = new MemoryData();
    const visible = { id: "i1", teamId: "t", title: "a", hidden: false, assigneeId: null, updatedAt: 0, archivedAt: null, archivedBy: null };
    db.put("user", { id: "alice", name: "Alice" });
    db.put("issue", visible);
    db.put("issue", { ...visible, id: "i2", hidden: true });
    const source: AccessRowSource = { rows: (model) => db.all(model), get: (model, id) => db.get(model, id) ?? undefined };
    const readable = async (viewer: string | null) => [...evaluateRows(access.plan, source, { id: viewer, tokens: new Set(await viewerTokens(access, permissions, db, { id: viewer })) }).rows.issue!];
    expect(await readable("alice")).toEqual(["i1"]);
    expect(await readable(null)).toEqual([]);
    const oracle = new RuleInterpreter(permissions, db);
    expect(await oracle.canRead("issue", visible, { id: "alice" })).toBe(true);
    expect(await oracle.canRead("issue", visible, { id: null })).toBe(false);
  });

  it("compiles claims to claim atoms the session's tokens satisfy, in $.anyOf, $.or and $.and", async () => {
    const staffClaim = declareClaim("staff");
    const permissions = define([
      rules("user", { read: (user, $) => $.or(user.id.is($.viewer.id), $.claim(staffClaim)) }),
      rules("team", {
        read: (team, $) => {
          return $.anyOf({ member: team.members.some((member) => member.userId.is($.viewer.id)), staff: $.claim(staffClaim) });
        },
      }),
      rules("teamMember", { read: (member, $) => member.team.members.some((m) => m.userId.is($.viewer.id)) }),
      rules("issue", { read: (issue, $) => $.or(issue.team.members.some((m) => m.userId.is($.viewer.id)), $.and($.claim(staffClaim), $.not(issue.hidden))) }),
    ]);
    const access = compilePlan(issuesSchema, permissions);
    expect(access.plan.models.issue!.read.map((term) => term.atoms)).toEqual([
      [{ type: "fkToken", kind: "team.members", column: "teamId" }],
      [{ type: "claim", name: "staff" }, { type: "local", condition: { type: "ne", field: "hidden", value: true } }],
    ]);
    expect(access.plan.models.team!.read.map((term) => term.name)).toEqual(["member", "staff"]);
    expect(access.plan.models.teamMember!.read.flatMap((term) => term.atoms)).not.toContainEqual({ type: "claim", name: "staff" });

    const db = new MemoryData();
    const open = { id: "i1", teamId: "t1", title: "a", hidden: false, assigneeId: null, updatedAt: 0, archivedAt: null, archivedBy: null };
    const hidden = { ...open, id: "i2", hidden: true };
    db.put("user", { id: "alice", name: "Alice" });
    db.put("team", { id: "t1", name: "Ops" });
    db.put("issue", open);
    db.put("issue", hidden);
    // Claim tokens come from the session, never from the viewer's stored memberships.
    expect(await viewerTokens(access, permissions, db, { id: "alice" })).not.toContain("claim:staff|*");
    const source: AccessRowSource = { rows: (model) => db.all(model), get: (model, id) => db.get(model, id) ?? undefined };
    const staffTokens = new Set(await viewerTokens(access, permissions, db, { id: "alice", claims: { staff: true } }));
    expect([...evaluateRows(access.plan, source, { id: "alice", tokens: staffTokens }).rows.issue!]).toEqual(["i1"]);

    const interpreter = new RuleInterpreter(permissions, db);
    const staff = { id: "alice", claims: { staff: true as const } };
    expect(await interpreter.canRead("issue", open, staff)).toBe(true);
    expect(await interpreter.canRead("issue", hidden, staff)).toBe(false);
    expect(await interpreter.canRead("issue", open, { id: "alice" })).toBe(false);
    expect(await interpreter.canRead("user", { id: "bob", name: "Bob" }, staff)).toBe(true);
  });

  it("compiles a missing claim to a deny and a claim next to a viewer condition to both atoms", () => {
    const staffClaim = declareClaim("staff");
    expect(atoms(define([rules("issue", { read: (issue, $) => $.and($.authenticated, $.not($.claim(staffClaim)), $.not(issue.hidden)) })]), "issue")).toEqual([
      [{ type: "authenticated" }, { type: "deny", token: { type: "claim", name: "staff" } }, { type: "local", condition: { type: "ne", field: "hidden", value: true } }],
    ]);
    expect(atoms(define([rules("issue", { read: (issue, $) => $.and($.claim(staffClaim), $.viewer.row.name.is("Ann"), $.not(issue.hidden)) })]), "issue")).toEqual([
      [{ type: "claim", name: "staff" }, { type: "local", condition: { type: "ne", field: "hidden", value: true } }, { type: "global", kind: 'viewer[viewer.name="Ann"]' }],
    ]);
    expect(() => declareClaim("not a name")).toThrow();
    // One name is one claim on the wire: two kinds of it are refused.
    expect(() => define([rules("issue", { read: (issue, $) => $.or($.claim(staffClaim), issue.title.is($.claim(declareClaim("staff").string()))) })])).toThrow(/two claims are named "staff"/);
  });

  it("the plan with viewer tokens agrees with the rule interpreter on random worlds (oracle)", async () => {
    await fc.assert(
      fc.asyncProperty(worldShape, async (shape) => {
        const world = buildWorld(shape);
        const db = new MemoryData();
        for (const [model, rows] of Object.entries(world.rows)) for (const row of rows) db.put(model, row);
        const source: AccessRowSource = { rows: (model) => db.all(model), get: (model, id) => db.get(model, id) ?? undefined };
        const oracle = new RuleInterpreter(agencyPermissions, db);
        for (const viewer of [...world.memberIds, null]) {
          const tokens = new Set(await viewerTokens(compiled, agencyPermissions, db, { id: viewer }));
          const evaluation = evaluateRows(compiled.plan, source, { id: viewer, tokens });
          for (const [model, rows] of Object.entries(world.rows)) {
            if (!evaluation.rows[model]) continue;
            for (const row of rows) {
              const granted = evaluation.rows[model]!.has(row.id as string);
              const allowed = await oracle.canRead(model, row, { id: viewer });
              if (granted !== allowed) throw new Error(`${model} ${JSON.stringify(row)} viewer=${viewer} plan=${granted} oracle=${allowed} tokens=${[...tokens].join(",")}`);
            }
          }
        }
      }),
      { numRuns: 150 },
    );
  });
});
