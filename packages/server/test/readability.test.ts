import { describe, expect, expectTypeOf, it, vi } from "vitest";
import type { EntitiesOf } from "@clientdb/client";
import { createSchema, declareClaim, model, t } from "@clientdb/schema";
import { compilePlan, createEngine, defineModelRules, definePermissions, defineRule } from "@clientdb/server";
import { unprovenRelations } from "../src/permissions/readability";

const staffClaim = declareClaim("staff");

const schema = createSchema({
  user: model({ name: t.string() }),
  team: model({ name: t.string(), owner: t.belongsTo("user", { inverse: "ownedTeams" }) }),
  member: model({ team: t.belongsTo("team", { inverse: "members" }), user: t.belongsTo("user", { inverse: "memberships" }) }),
  issue: model({ title: t.string(), team: t.belongsTo("team", { inverse: "issues" }) }),
  note: model({ body: t.string(), issue: t.belongsTo("issue", { inverse: "notes" }) }),
});

const isMember = defineRule(schema, "team", (team, $) => team.members.some((member) => member.userId.is($.viewer.id)), { name: "team.member" });

function unproven(rules: Parameters<typeof definePermissions<typeof schema>>[1]) {
  const permissions = definePermissions(schema, rules);
  return unprovenRelations(schema, compilePlan(schema, permissions), (model, relation) => (schema.meta as Record<string, (typeof schema.meta)["team"]>)[model]!.forward[relation]!.mayBeUnreadable === true);
}

describe("required relations readable wherever their row is", () => {
  const base = [
    defineModelRules(schema, "user", { read: (user, $) => $.or(user.id.is($.viewer.id), $.claim(staffClaim)) }),
    defineModelRules(schema, "member", { read: (member) => isMember(member.team) }),
  ];

  it("proves a narrower membership (the same one with a filter) and not a wider one", () => {
    const withRole = createSchema({
      user: model({ name: t.string() }),
      team: model({ name: t.string() }),
      member: model({ team: t.belongsTo("team", { inverse: "members" }), user: t.belongsTo("user", { inverse: "memberships" }), role: t.enum(["member", "admin"]) }),
      issue: model({ title: t.string(), team: t.belongsTo("team", { inverse: "issues" }) }),
    });
    const member = defineRule(withRole, "team", (team, $) => team.members.some((m) => m.userId.is($.viewer.id)));
    const admin = defineRule(withRole, "team", (team, $) => team.members.some((m) => $.and(m.userId.is($.viewer.id), m.role.is("admin"))), { name: "team.admin" });
    const check = (teamRead: typeof member, issueRead: typeof member) => {
      const permissions = definePermissions(withRole, [
        defineModelRules(withRole, "user", { read: (user, $) => user.id.is($.viewer.id) }),
        defineModelRules(withRole, "member", { read: (m) => member(m.team) }),
        defineModelRules(withRole, "team", { read: (team) => teamRead(team) }),
        defineModelRules(withRole, "issue", { read: (issue) => issueRead(issue.team) }),
      ]);
      return unprovenRelations(withRole, compilePlan(withRole, permissions), () => false).filter((relation) => relation === "issue.team");
    };
    expect(check(member, admin)).toEqual([]);
    expect(check(admin, member)).toEqual(["issue.team"]);
  });

  it("proves an edge, a shared claim and a membership named through the relation's own key", () => {
    expect(
      unproven([
        ...base,
        defineModelRules(schema, "team", { read: (team, $) => $.or(isMember(team), $.claim(staffClaim)) }),
        defineModelRules(schema, "issue", { read: (issue, $) => $.or(isMember(issue.team), $.claim(staffClaim)) }),
        defineModelRules(schema, "note", { read: (note, $) => $.canRead(note.issue) }),
      ]),
    ).toEqual(["team.owner", "member.user"]);
  });

  it("proves a parent the row's readers own: the team's owner read as the viewer's own row", () => {
    expect(
      unproven([
        ...base,
        defineModelRules(schema, "team", { read: (team, $) => $.or(team.ownerId.is($.viewer.id), $.claim(staffClaim)) }),
        defineModelRules(schema, "issue", { read: (_issue, $) => $.claim(staffClaim) }),
        defineModelRules(schema, "note", { read: (note, $) => $.canRead(note.issue) }),
      ]),
    ).toEqual(["member.team", "member.user"]);
  });

  it("reports a parent the row's readers may not read: the team's owner for its members", () => {
    expect(unproven([...base, defineModelRules(schema, "team", { read: (team) => isMember(team) }), defineModelRules(schema, "issue", { read: (issue) => isMember(issue.team) }), defineModelRules(schema, "note", { read: (note, $) => $.canRead(note.issue) })])).toContain("team.owner");
    expect(unproven([...base, defineModelRules(schema, "team", { read: (team) => isMember(team) }), defineModelRules(schema, "issue", { read: (_issue, $) => $.claim(staffClaim) }), defineModelRules(schema, "note", { read: (note, $) => $.canRead(note.issue) })])).toContain("issue.team");
  });

  it("warns once per plan at engine creation, naming the relations and the fixes", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const permissions = definePermissions(schema, [...base, defineModelRules(schema, "team", { read: (team) => isMember(team) }), defineModelRules(schema, "issue", { read: (issue) => isMember(issue.team) }), defineModelRules(schema, "note", { read: (note, $) => $.canRead(note.issue) })]);
    createEngine({ schema, permissions, database: "postgres://unused" });
    createEngine({ schema, permissions, database: "postgres://unused" });
    const messages = warn.mock.calls.map((call) => String(call[0])).filter((message) => message.includes("required relations"));
    warn.mockRestore();
    expect(messages).toHaveLength(1);
    expect(messages[0]).toContain("team.owner");
    expect(messages[0]).toContain(".mayBeUnreadable()");
  });

  it(".mayBeUnreadable() silences the check and types the relation nullable", () => {
    const marked = createSchema({
      user: model({ name: t.string() }),
      team: model({ name: t.string(), owner: t.belongsTo("user", { inverse: "ownedTeams" }).mayBeUnreadable() }),
    });
    const permissions = definePermissions(marked, [defineModelRules(marked, "user", { read: (user, $) => user.id.is($.viewer.id) }), defineModelRules(marked, "team", { read: (_team, $) => $.authenticated })]);
    expect(unprovenRelations(marked, compilePlan(marked, permissions), (model, relation) => (marked.meta as Record<string, (typeof marked.meta)["team"]>)[model]!.forward[relation]!.mayBeUnreadable === true)).toEqual([]);
    expect(marked.meta.team!.forward.owner!.nullable).toBe(false);
    type Team = EntitiesOf<typeof marked>["Team"];
    expectTypeOf<Team["owner"]>().toEqualTypeOf<EntitiesOf<typeof marked>["User"] | null>();
    expectTypeOf<Team["ownerId"]>().toEqualTypeOf<string>();
  });
});
