import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { evaluateRows, sessionTokens, type AccessRowSource, type SessionClaims } from "@clientdb/core";
import { currentTeamClaim, issuesSchema, staffClaim } from "@clientdb/fixtures";
import { type ClientModelNames } from "@clientdb/schema";
import {
  AccessCompileError,
  compilePlan,
  defineModelRules,
  definePermissions,
  MemoryData,
  RuleInterpreter,
  viewerTokens,
  type Condition,
  type ModelPermissions,
  type PermissionHelpers,
  type RowRef,
  type Rule,
  type RuleSet,
} from "@clientdb/server";
import { heldTokens } from "../src/permissions/plan";

type IssuesSchema = typeof issuesSchema;
const rules = <N extends ClientModelNames<IssuesSchema>>(model: N, permissions: ModelPermissions<IssuesSchema, N>) => defineModelRules(issuesSchema, model, permissions);

/** Every model but issue gets a fixed rule; comments read through `$.canRead(issue)`, so expansion is covered too. */
function permissionsWith(issueRead: Rule<IssuesSchema, "issue">) {
  const sets: RuleSet<IssuesSchema>[] = [
    rules("user", { read: (_user, $) => $.authenticated }),
    rules("team", { read: (team, $) => team.members.some((member) => member.userId.is($.viewer.id)) }),
    rules("teamMember", { read: (member, $) => $.canRead(member.team) }),
    rules("issue", { read: issueRead }),
    rules("comment", { read: (comment, $) => $.canRead(comment.issue) }),
  ];
  return definePermissions(issuesSchema, sets, { strict: false });
}

interface World {
  readonly users: { id: string; name: string }[];
  readonly teams: { id: string; name: string }[];
  readonly members: { id: string; userId: string; teamId: string; role: string }[];
  readonly issues: { id: string; teamId: string; title: string; hidden: boolean; assigneeId: string | null; updatedAt: number; archivedAt: null; archivedBy: null }[];
  readonly comments: { id: string; issueId: string; body: string }[];
}

const userIds = ["ann", "bob", "cy"];
const teamIds = ["t1", "t2"];

const worldShape: fc.Arbitrary<World> = fc
  .record({
    members: fc.array(fc.record({ userId: fc.constantFrom(...userIds), teamId: fc.constantFrom(...teamIds), role: fc.constantFrom("member", "admin") }), { maxLength: 5 }),
    issues: fc.array(
      fc.record({ teamId: fc.constantFrom(...teamIds), title: fc.constantFrom("a", "b"), hidden: fc.boolean(), assigneeId: fc.constantFrom(null, ...userIds) }),
      { minLength: 1, maxLength: 4 },
    ),
    comments: fc.array(fc.record({ issue: fc.nat(3), body: fc.constantFrom("pin", "x") }), { maxLength: 5 }),
  })
  .map(({ members, issues, comments }) => {
    const issueRows = issues.map((issue, index) => ({ id: `i${index}`, ...issue, updatedAt: 0, archivedAt: null, archivedBy: null }));
    return {
      users: userIds.map((id) => ({ id, name: id === "ann" ? "Ann" : "Other" })),
      teams: teamIds.map((id) => ({ id, name: id })),
      members: members.map((member, index) => ({ id: `m${index}`, ...member })),
      issues: issueRows,
      comments: comments.map((comment, index) => ({ id: `c${index}`, issueId: issueRows[comment.issue % issueRows.length]!.id, body: comment.body })),
    };
  });

type Piece = (issue: RowRef<IssuesSchema, "issue">, $: PermissionHelpers<IssuesSchema>) => Condition;

/** Rule pieces: every anchor kind, row guards, viewer filters, memberships near and far, and their mixtures. */
const pieces: Record<string, Piece> = {
  public: (_issue, $) => $.public,
  authenticated: (_issue, $) => $.authenticated,
  staff: (_issue, $) => $.claim(staffClaim),
  assignee: (issue, $) => issue.assigneeId.is($.viewer.id),
  member: (issue, $) => issue.team.members.some((member) => member.userId.is($.viewer.id)),
  admin: (issue, $) => issue.team.members.some((member) => $.and(member.userId.is($.viewer.id), member.role.is("admin"))),
  visible: (issue, $) => $.not(issue.hidden),
  hidden: (issue) => issue.hidden,
  titled: (issue) => issue.title.is("a"),
  ann: (_issue, $) => $.viewer.row.name.is("Ann"),
  pinnedForSignedIn: (issue, $) => issue.comments.some((comment) => $.and($.authenticated, comment.body.is("pin"))),
  pinnedForStaff: (issue, $) => issue.comments.some((comment) => $.and($.claim(staffClaim), comment.body.is("pin"))),
  pinnedForAnn: (issue, $) => issue.comments.some((comment) => $.and($.viewer.row.name.is("Ann"), comment.body.is("pin"))),
  pinnedPublic: (issue, $) => $.and($.public, issue.comments.some((comment) => comment.body.is("pin"))),
  currentTeam: (issue, $) => issue.teamId.is($.claim(currentTeamClaim)),
  otherTeam: (issue, $) => issue.teamId.isNot($.claim(currentTeamClaim)),
  memberOfCurrentTeam: (issue, $) => issue.team.members.some((member) => $.and(member.userId.is($.viewer.id), member.teamId.is($.claim(currentTeamClaim)))),
  adminOfCurrentTeam: (issue, $) => issue.team.members.some((member) => $.and(member.userId.is($.viewer.id), member.team.id.is($.claim(currentTeamClaim)), member.role.is("admin"))),
};

type Shape = { readonly t: "piece"; readonly name: string } | { readonly t: "and" | "or"; readonly items: readonly Shape[] } | { readonly t: "not"; readonly item: Shape };

const shape: fc.Arbitrary<Shape> = fc.letrec<{ shape: Shape }>((tie) => ({
  shape: fc.oneof(
    { depthSize: "small", withCrossShrink: true },
    fc.constantFrom(...Object.keys(pieces)).map((name): Shape => ({ t: "piece", name })),
    fc.record({ t: fc.constantFrom("and" as const, "or" as const), items: fc.array(tie("shape"), { minLength: 2, maxLength: 3 }) }),
    tie("shape").map((item): Shape => ({ t: "not", item })),
  ),
})).shape;

function build(node: Shape): Rule<IssuesSchema, "issue"> {
  return (issue, $) => {
    if (node.t === "piece") return pieces[node.name]!(issue, $);
    if (node.t === "not") return $.not(build(node.item)(issue, $));
    const items = node.items.map((item) => build(item)(issue, $));
    return node.t === "and" ? $.and(...items) : $.or(...items);
  };
}

const describeShape = (node: Shape): string => (node.t === "piece" ? node.name : node.t === "not" ? `not(${describeShape(node.item)})` : `${node.t}(${node.items.map(describeShape).join(", ")})`);

/**
 * Where the compiled plan and the interpreter disagree: a row the plan grants a viewer (with the tokens its
 * memberships give it) that the rules refuse, or, for signed-in viewers, one the rules allow that the plan misses.
 * Signed-out viewers read only `$.public` rows, so the plan may give them less than the interpreter.
 */
async function disagreements(issueRead: Rule<IssuesSchema, "issue">, world: World) {
  const permissions = permissionsWith(issueRead);
  const compiled = compilePlan(issuesSchema, permissions);
  const db = new MemoryData();
  for (const row of world.users) db.put("user", row);
  for (const row of world.teams) db.put("team", row);
  for (const row of world.members) db.put("teamMember", row);
  for (const row of world.issues) db.put("issue", row);
  for (const row of world.comments) db.put("comment", row);
  const source: AccessRowSource = { rows: (model) => db.all(model), get: (model, id) => db.get(model, id) ?? undefined };
  const interpreter = new RuleInterpreter(permissions, db);
  const found: string[] = [];
  for (const viewer of [...userIds, null]) {
    const claimSets: SessionClaims[] = [{}, { staff: true }, { currentTeam: "t1" }, { staff: true, currentTeam: "t2" }];
    for (const claims of claimSets) {
      if (viewer === null && Object.keys(claims).length) continue;
      const tokens = new Set(heldTokens(sessionTokens(viewer, claims), await viewerTokens(compiled, permissions, db, { id: viewer })));
      const evaluation = evaluateRows(compiled.plan, source, { id: viewer, tokens });
      for (const [model, rows] of [["issue", world.issues], ["comment", world.comments]] as const) {
        for (const row of rows) {
          const granted = evaluation.rows[model]!.has(row.id);
          const allowed = await interpreter.canRead(model, row, { id: viewer, claims });
          if (granted ? !allowed : allowed && viewer !== null) found.push(`${model} ${row.id} viewer=${viewer} claims=${JSON.stringify(claims)}: plan=${granted} interpreter=${allowed}`);
        }
      }
    }
  }
  return found;
}

const sample: World = {
  users: userIds.map((id) => ({ id, name: id === "ann" ? "Ann" : "Other" })),
  teams: teamIds.map((id) => ({ id, name: id })),
  members: [{ id: "m0", userId: "bob", teamId: "t1", role: "member" }],
  issues: [
    { id: "i0", teamId: "t1", title: "a", hidden: false, assigneeId: null, updatedAt: 0, archivedAt: null, archivedBy: null },
    { id: "i1", teamId: "t2", title: "b", hidden: true, assigneeId: "bob", updatedAt: 0, archivedAt: null, archivedBy: null },
  ],
  comments: [{ id: "c0", issueId: "i0", body: "x" }],
};

describe("the compiled access plan grants exactly what the rules allow", () => {
  it("keeps $.authenticated and viewer conditions that sit next to $.public", async () => {
    expect(await disagreements((issue, $) => $.and($.public, $.authenticated, $.not(issue.hidden)), sample)).toEqual([]);
    expect(await disagreements((issue, $) => $.and($.public, $.viewer.row.name.is("Ann"), $.not(issue.hidden)), sample)).toEqual([]);
  });

  it("refuses memberships of related rows that reach the viewer through another relation", () => {
    for (const rule of [pieces.pinnedForSignedIn!, pieces.pinnedForStaff!, pieces.pinnedForAnn!]) {
      expect(() => compilePlan(issuesSchema, permissionsWith(rule))).toThrow(AccessCompileError);
    }
  });

  it("refuses a negated membership nested inside another membership instead of dropping it", () => {
    const nested = permissionsWith((issue, $) =>
      issue.comments.some((comment) => {
        return $.and(comment.issue.assigneeId.is($.viewer.id), $.not(comment.issue.team.members.some((member) => member.userId.is($.viewer.id))));
      }),
    );
    expect(() => compilePlan(issuesSchema, nested)).toThrow(AccessCompileError);
  });

  it("agrees with the rule interpreter for random rules and worlds", async () => {
    let compiled = 0;
    await fc.assert(
      fc.asyncProperty(shape, worldShape, async (rule, world) => {
        let found: string[];
        try {
          found = await disagreements(build(rule), world);
        } catch (error) {
          // Rules outside the compilable fragment are refused when compiled, never evaluated.
          if (error instanceof AccessCompileError) return;
          throw error;
        }
        compiled++;
        if (found.length) throw new Error(`${describeShape(rule)}\n${found.join("\n")}`);
      }),
      { numRuns: 400 },
    );
    expect(compiled).toBeGreaterThan(100);
  });
});
