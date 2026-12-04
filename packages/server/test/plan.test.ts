import { describe, expect, it } from "vitest";
import { evaluateRows, sessionTokens, type AccessRowSource, type SessionClaims } from "@clientdb/core";
import { issuesSchema } from "@clientdb/fixtures";
import { createSchema, declareClaim, model, t, type ClientModelNames } from "@clientdb/schema";
import {
  AccessCompileError,
  compilePlan,
  defineModelRules,
  definePermissions,
  defineRule,
  MemoryData,
  RuleInterpreter,
  viewerTokens,
  type ModelPermissions,
  type Permissions,
  type RuleSet,
} from "@clientdb/server";
import { scalePermissions } from "../../../bench/scale/app";
import { sharekitPermissions } from "../../prisma/test/sharekit/sharekit";
import { makeAgencyPermissions } from "./agency";
import { framecastPermissions } from "./framecast";
import { issuesPermissions } from "./issuesPermissions";

/** `bench/server.ts`'s rules (that file runs the benchmark when imported). */
function benchServerPermissions() {
  const isMember = defineRule(issuesSchema, "team", (team, $) => team.members.some((m) => m.userId.is($.viewer.id)), { name: "team.member" });
  const isAdmin = defineRule(issuesSchema, "team", (team, $) => team.members.some((m) => $.and(m.userId.is($.viewer.id), m.role.is("admin"))), { name: "team.admin" });
  return definePermissions(issuesSchema, [
    defineModelRules(issuesSchema, "user", { read: (u, $) => $.or(u.id.is($.viewer.id), u.memberships.some((m) => isMember(m.team))) }),
    defineModelRules(issuesSchema, "team", { read: (team) => isMember(team) }),
    defineModelRules(issuesSchema, "teamMember", { read: (m) => isMember(m.team) }),
    defineModelRules(issuesSchema, "issue", { read: (i, $) => $.anyOf({ visible: [$.not(i.hidden), isMember(i.team)], hidden: [i.hidden, isAdmin(i.team)] }) }),
    defineModelRules(issuesSchema, "comment", { read: (c, $) => $.canRead(c.issue) }),
  ]);
}

/** Each model's rules compiled alone: its terms, or the compile error. */
function compileEachModel(permissions: Permissions<any>): Record<string, unknown> {
  return Object.fromEntries(
    Object.keys(permissions.read).map((model) => {
      const alone = { ...permissions, read: { [model]: permissions.read[model]! }, fieldRead: { [model]: permissions.fieldRead[model] ?? {} } };
      try {
        return [model, compilePlan(permissions.schema, alone).plan.models[model]];
      } catch (error) {
        if (!(error instanceof AccessCompileError)) throw error;
        return [model, `AccessCompileError: ${error.message}`];
      }
    }),
  );
}

describe("compilePlan: the repo's permission fixtures", () => {
  const fixtures: Record<string, Permissions<any>> = {
    issues: issuesPermissions,
    benchServer: benchServerPermissions(),
    scale: scalePermissions,
    sharekit: sharekitPermissions,
    framecast: framecastPermissions,
    agency: makeAgencyPermissions(),
    agencyV2: makeAgencyPermissions({ restrictedVisibleToTeam: true }),
  };

  it.each(Object.keys(fixtures))("%s: every model compiles", (name) => {
    const permissions = fixtures[name]!;
    const outcomes = compileEachModel(permissions);
    expect(Object.entries(outcomes).filter(([, outcome]) => typeof outcome === "string")).toEqual([]);
    expect(() => compilePlan(permissions.schema, permissions)).not.toThrow();
    expect(outcomes).toMatchSnapshot();
  });

  it("gives viewers tokens of the kinds their memberships grant", async () => {
    const { user: _user, ...read } = issuesPermissions.read;
    const permissions = { ...issuesPermissions, read };
    const compiled = compilePlan(issuesSchema, permissions);
    expect([...compiled.kinds.keys()].sort()).toEqual(["team.admin", "team.member"]);
    expect(compiled.membershipSources).toEqual([{ model: "teamMember", viewerField: "userId", fields: new Set(["userId", "teamId", "role"]) }]);
    const data = new MemoryData();
    for (const id of ["u1", "u2", "u3"]) data.put("user", { id, name: id });
    for (const id of ["t1", "t2"]) data.put("team", { id, name: id });
    data.put("teamMember", { id: "m1", userId: "u1", teamId: "t1", role: "admin" });
    data.put("teamMember", { id: "m2", userId: "u1", teamId: "t2", role: "member" });
    data.put("teamMember", { id: "m3", userId: "u2", teamId: "t2", role: "admin" });
    const granted: Record<string, string[]> = {
      u1: ["team.admin|t1", "team.member|t1", "team.member|t2"],
      u2: ["team.admin|t2", "team.member|t2"],
      u3: [],
    };
    for (const [viewer, kinds] of Object.entries(granted)) {
      const tokens = await viewerTokens(compiled, permissions, data, { id: viewer, claims: { staff: true } });
      const session = sessionTokens(viewer, { staff: true });
      expect(tokens.filter((token) => !session.includes(token))).toEqual(kinds);
      expect(tokens).toEqual(expect.arrayContaining(session));
    }
    expect(await viewerTokens(compiled, permissions, data, { id: null })).toEqual(["public|*"]);
    expect(await viewerTokens(compiled, permissions, data, { id: "u1" })).toEqual(["authenticated|*", "public|*", "team.admin|t1", "team.member|t1", "team.member|t2", "user|u1"]);
  });

  it("gives viewers a token for every user they share a team with", async () => {
    const compiled = compilePlan(issuesSchema, issuesPermissions);
    const teammate = [...compiled.kinds.values()].find((kind) => kind.anchor.t === "composed")!;
    expect(teammate.anchor).toEqual({ t: "composed", source: "teamMember", fk: "userId", via: "teamId", inner: "team.member", filter: null });
    expect(compiled.plan.models.user!.read.flatMap((term) => term.atoms)).toContainEqual({ type: "id", kind: teammate.id });
    const data = new MemoryData();
    for (const id of ["u1", "u2", "u3"]) data.put("user", { id, name: id });
    for (const id of ["t1", "t2"]) data.put("team", { id, name: id });
    data.put("teamMember", { id: "m1", userId: "u1", teamId: "t1", role: "admin" });
    data.put("teamMember", { id: "m2", userId: "u1", teamId: "t2", role: "member" });
    data.put("teamMember", { id: "m3", userId: "u2", teamId: "t2", role: "admin" });
    const teammates = async (viewer: string) =>
      (await viewerTokens(compiled, issuesPermissions, data, { id: viewer })).filter((token) => token.startsWith(`${teammate.id}|`)).map((token) => token.slice(teammate.id.length + 1));
    expect(await teammates("u1")).toEqual(["u1", "u2"]);
    expect(await teammates("u2")).toEqual(["u1", "u2"]);
    expect(await teammates("u3")).toEqual([]);
    const interpreter = new RuleInterpreter(issuesPermissions, data);
    const source: AccessRowSource = { rows: (name) => data.all(name), get: (name, id) => data.get(name, id) ?? undefined };
    for (const viewer of ["u1", "u2", "u3"]) {
      const evaluation = evaluateRows(compiled.plan, source, { id: viewer, tokens: new Set(await viewerTokens(compiled, issuesPermissions, data, { id: viewer })) });
      for (const user of data.all("user")) expect(evaluation.rows.user!.has(user.id as string)).toBe(await interpreter.canRead("user", user, { id: viewer }));
    }
  });
});

/* ------------------------------------------------------------------------------------------------
 * A schema exercising every atom
 * ---------------------------------------------------------------------------------------------- */

const staffClaim = declareClaim("staff");
const user = model({ name: t.string(), role: t.enum(["admin", "member"]).default("member"), active: t.boolean().default(true) });
const org = model({ name: t.string() });
const team = model({
  org: t.belongsTo("org", { inverse: "teams" }),
  owner: t.belongsTo("user", { inverse: "ownedTeams" }),
  plan: t.enum(["pro", "free"]),
  code: t.string().restricted(),
});
const member = model({ team: t.belongsTo("team", { inverse: "members" }), user: t.belongsTo("user", { inverse: "memberships" }), role: t.enum(["admin", "member"]) });
const project = model({
  team: t.belongsTo("team", { inverse: "projects" }),
  owner: t.belongsTo("user", { inverse: "ownedProjects" }).nullable(),
  published: t.boolean(),
  secret: t.string().restricted(),
});
const block = model({ project: t.belongsTo("project", { inverse: "blocks" }), user: t.belongsTo("user", { inverse: "blocks" }) });
const task = model({
  project: t.belongsTo("project", { inverse: "tasks" }),
  assignee: t.belongsTo("user", { inverse: "assigned" }).nullable(),
  status: t.enum(["open", "done", "archived"]),
  note: t.string().restricted(),
});
const schema = createSchema({ user, org, team, member, project, block, task });
type Schema = typeof schema;

const isMember = defineRule(schema, "team", (row, $) => row.members.some((m) => m.userId.is($.viewer.id)), { name: "team.member" });
const isAdmin = defineRule(schema, "team", (row, $) => row.members.some((m) => $.and(m.userId.is($.viewer.id), m.role.is("admin"))), { name: "team.admin" });
const rules = <N extends ClientModelNames<Schema>>(name: N, permissions: ModelPermissions<Schema, N>) => defineModelRules(schema, name, permissions);
const orgAdmins = { members: (viewer: string) => (viewer === "u1" ? ["o1"] : viewer === "u2" ? ["o1", "o2"] : []) };

const fullRules = [
  rules("user", { read: (row, $) => $.or(row.id.is($.viewer.id), $.and($.authenticated, row.role.is("admin")), $.claim(staffClaim)) }),
  rules("org", { read: (row, $) => $.or($.group("orgAdmins", row.id), $.claim(staffClaim)) }),
  rules("team", {
    read: { when: (row, $) => $.or(isMember(row), row.ownerId.is($.viewer.id), $.and($.canRead(row.org), row.plan.is("pro"))), fields: { code: (row) => isAdmin(row) } },
  }),
  rules("member", { read: (row, $) => $.canRead(row.team) }),
  rules("project", {
    read: {
      when: (row, $) => $.and($.not(row.blocks.some((b) => b.userId.is($.viewer.id))), $.or($.canRead(row.team), row.ownerId.is($.viewer.id), $.and(row.published, $.public))),
      fields: { secret: (row, $) => $.or(isAdmin(row.team), $.and($.canRead(row.team), row.team.ownerId.is($.viewer.id)), $.and($.canRead(row.team), row.team.plan.is("pro"), $.viewer.row.role.is("admin"))) },
    },
  }),
  rules("block", { read: (row, $) => row.userId.is($.viewer.id) }),
  rules("task", {
    read: {
      when: (row, $) => $.or($.and($.canRead(row.project), row.status.in(["open", "done"])), $.and(row.assigneeId.is($.viewer.id), $.viewer.row.active), $.and($.not($.claim(staffClaim)), row.status.is("archived"), $.canRead(row.project))),
      fields: { note: (row, $) => $.or(row.assigneeId.is($.viewer.id), $.claim(staffClaim), $.and($.canRead(row.project), row.project.ownerId.isNot($.viewer.id))) },
    },
  }),
];
const fullPermissions = definePermissions(schema, fullRules as RuleSet<Schema>[], { groups: { orgAdmins } });

describe("compilePlan", () => {
  it("compiles every atom kind", () => {
    const compiled = compilePlan(schema, fullPermissions);
    const models = compiled.plan.models;
    expect(models.team!.read).toEqual([
      { atoms: [{ type: "id", kind: "team.member" }], name: "team.member" },
      { atoms: [{ type: "token", kind: "user", column: "ownerId" }] },
      { atoms: [{ type: "edge", relation: "org", column: "orgId", model: "org" }, { type: "local", condition: { type: "eq", field: "plan", value: "pro" } }] },
    ]);
    expect(models.org!.read).toEqual([{ atoms: [{ type: "id", kind: "orgAdmins" }] }, { atoms: [{ type: "claim", name: "staff" }] }]);
    expect(models.project!.read.map((term) => term.atoms)).toEqual([
      [{ type: "deny", token: { type: "id", kind: "project.blocks" } }, { type: "edge", relation: "team", column: "teamId", model: "team" }],
      [{ type: "deny", token: { type: "id", kind: "project.blocks" } }, { type: "token", kind: "user", column: "ownerId" }],
      [{ type: "deny", token: { type: "id", kind: "project.blocks" } }, { type: "local", condition: { type: "eq", field: "published", value: true } }, { type: "public" }],
    ]);
    expect(models.project!.fields.secret!.map((term) => term.atoms)).toEqual([
      [{ type: "fkToken", kind: "team.admin", column: "teamId" }],
      [{ type: "edge", relation: "team", column: "teamId", model: "team" }, { type: "parent", relation: "team", column: "teamId", model: "team", condition: { type: "eq", field: "ownerId", value: { viewerId: true } } }],
      [
        { type: "edge", relation: "team", column: "teamId", model: "team" },
        { type: "parent", relation: "team", column: "teamId", model: "team", condition: { type: "eq", field: "plan", value: "pro" } },
        { type: "global", kind: 'viewer[viewer.role="admin"]' },
      ],
    ]);
    expect(models.task!.read.map((term) => term.atoms)).toEqual([
      [{ type: "edge", relation: "project", column: "projectId", model: "project" }, { type: "local", condition: { type: "in", field: "status", values: ["open", "done"] } }],
      [{ type: "token", kind: "user", column: "assigneeId" }, { type: "global", kind: "viewer[viewer.active=true]" }],
      [{ type: "deny", token: { type: "claim", name: "staff" } }, { type: "local", condition: { type: "eq", field: "status", value: "archived" } }, { type: "edge", relation: "project", column: "projectId", model: "project" }],
    ]);
    expect([...compiled.kinds.keys()].sort()).toEqual(["orgAdmins", "project.blocks", "team.admin", "team.member", 'viewer[viewer.active=true]', 'viewer[viewer.role="admin"]']);
    expect(compiled.membershipSources.map((source) => `${source.model}.${source.viewerField}`).sort()).toEqual(["block.userId", "member.userId"]);
    expect([...compiled.viewerFields].sort()).toEqual(["active", "role"]);
    expect(compiled.plan.hash).toBe(compilePlan(schema, fullPermissions).plan.hash);
  });

  it("agrees with the rule interpreter on random data", async () => {
    const compiled = compilePlan(schema, fullPermissions);
    let state = 7;
    const next = () => ((state = (Math.imul(state, 1103515245) + 12345) >>> 0) >>> 8) / (1 << 24);
    const pick = <T>(items: readonly T[]) => items[Math.floor(next() * items.length)]!;
    const users = ["u1", "u2", "u3"];
    let checked = 0;
    for (let round = 0; round < 150; round++) {
      const data = new MemoryData();
      const ids = (prefix: string, count: number) => Array.from({ length: count }, (_, index) => `${prefix}${index + 1}`);
      for (const id of users) data.put("user", { id, name: id, role: pick(["admin", "member"]), active: next() < 0.7 });
      for (const id of ids("o", 2)) data.put("org", { id, name: id });
      for (const id of ids("t", 3)) data.put("team", { id, orgId: pick(ids("o", 2)), ownerId: pick(users), plan: pick(["pro", "free"]), code: "c" });
      for (const id of ids("m", 4)) data.put("member", { id, teamId: pick(ids("t", 3)), userId: pick(users), role: pick(["admin", "member"]) });
      for (const id of ids("p", 4)) data.put("project", { id, teamId: pick(ids("t", 3)), ownerId: next() < 0.3 ? null : pick(users), published: next() < 0.4, secret: "s" });
      for (const id of ids("b", 2)) data.put("block", { id, projectId: pick(ids("p", 4)), userId: pick(users) });
      for (const id of ids("k", 6)) data.put("task", { id, projectId: pick(ids("p", 4)), assigneeId: next() < 0.3 ? null : pick(users), status: pick(["open", "done", "archived"]), note: "n" });
      const source: AccessRowSource = { rows: (name) => data.all(name), get: (name, id) => data.get(name, id) ?? undefined };
      const interpreter = new RuleInterpreter(fullPermissions, data);
      for (const viewer of users) {
        const claims: SessionClaims = next() < 0.3 ? { staff: true } : {};
        const tokens = new Set(await viewerTokens(compiled, fullPermissions, data, { id: viewer, claims }));
        const evaluation = evaluateRows(compiled.plan, source, { id: viewer, tokens });
        const session = { id: viewer, claims };
        for (const name of Object.keys(compiled.plan.models)) {
          for (const row of data.all(name)) {
            const id = row.id as string;
            expect(evaluation.rows[name]!.has(id), `round ${round} ${viewer} ${name} ${id}`).toBe(await interpreter.canRead(name, row, session));
            for (const field of schema.meta[name as keyof typeof schema.meta].restrictedFields) {
              expect(evaluation.fields[name]!.get(id)?.has(field) ?? false, `round ${round} ${viewer} ${name}.${field} ${id}`).toBe(await interpreter.canReadField(name, field, row, session));
            }
            checked++;
          }
        }
      }
    }
    expect(checked).toBe(150 * 3 * 24);
  });

  const build = (sets: RuleSet<Schema>[]) => compilePlan(schema, definePermissions(schema, sets, { strict: false, groups: { orgAdmins } }));

  it("compiles row.parent.field.is($.viewer.id) without an edge to a viewer-side kind on the row's own foreign key", () => {
    const compiled = build([rules("project", { read: (row, $) => row.team.ownerId.is($.viewer.id) })]);
    expect(compiled.plan.models.project!.read[0]!.atoms).toEqual([{ type: "fkToken", kind: "team.ownerId", column: "teamId" }]);
    expect(compiled.kinds.get("team.ownerId")!.anchor).toEqual({ t: "members", source: "team", fk: "id", viewerField: "ownerId", filter: null });
    expect(compiled.membershipSources).toContainEqual({ model: "team", viewerField: "ownerId", fields: new Set(["id", "ownerId"]) });
  });

  it("compiles a membership reached through another membership (teammates) to a composed viewer-side kind", () => {
    const compiled = build([rules("user", { read: (row) => row.memberships.some((m) => isMember(m.team)) })]);
    expect(compiled.plan.models.user!.read[0]!.atoms).toEqual([{ type: "id", kind: "user.memberships(team.member)" }]);
    expect(compiled.kinds.get("user.memberships(team.member)")!.anchor).toEqual({ t: "composed", source: "member", fk: "userId", via: "teamId", inner: "team.member", filter: null });
  });

  describe("rejects rules outside the plan, naming the fix", () => {
    const reject = (sets: RuleSet<Schema>[], message: RegExp) => {
      expect(() => build(sets)).toThrow(AccessCompileError);
      expect(() => build(sets)).toThrow(message);
    };

    it("a canRead through more than one relation", () => {
      reject([rules("task", { read: (row, $) => $.canRead(row.project.team) })], /read rule of "task": \$\.canRead\(row\.project\.team\) reads through 2 relations; an edge is one hop\. Use \$\.canRead\(row\.project\) and give "project" a read rule that reads \.team \(\$\.canRead\(project\.team\)\)/);
    });

    it("a canRead with except, which the rule language no longer has", () => {
      // @ts-expect-error $.canRead takes the row only
      expect(() => build([rules("member", { read: (row, $) => $.canRead(row.team, { except: ["x"] }) })])).toThrow(/\$\.canRead\(row, \{ except \}\) was removed.*Write the branches you allow explicitly/);
    });

    it("a path past the row's parent", () => {
      reject([rules("task", { read: (row, $) => $.and($.canRead(row.project), row.project.team.plan.is("pro")) })], /row\.project\.team\.plan reads past the row's parent; a condition may read the row's own columns or its parent's/);
    });

    it("a parent condition without an edge to the parent in the same term", () => {
      reject([rules("project", { read: (row, $) => $.or($.canRead(row.team), $.and($.authenticated, row.team.plan.is("pro"))) })], /team\.plan="pro" reads the parent "team" without \$\.canRead\(row\.team\)/);
      expect(() => build([rules("project", { read: (row, $) => $.and($.canRead(row.team), row.team.plan.is("pro")) })])).not.toThrow();
      expect(build([rules("project", { read: (row, $) => $.and($.authenticated, row.team.id.is("t1")) })]).plan.models.project!.read[0]!.atoms).toEqual([{ type: "authenticated" }, { type: "local", condition: { type: "eq", field: "teamId", value: "t1" } }]);
    });

    it("a token or local condition on a restricted column", () => {
      reject([rules("project", { read: (row, $) => $.and($.authenticated, row.secret.is("x")) })], /read rule of "project": secret="x" reads "project\.secret", which is restricted; clients that can't read it couldn't check the rule/);
      reject([rules("task", { read: { when: (row, $) => row.assigneeId.is($.viewer.id), fields: { note: (row, $) => row.note.is($.viewer.id) } } })], /field rule of "task\.note": note=viewer\.id reads "task\.note", which is restricted/);
      reject([rules("project", { read: (row, $) => $.and($.canRead(row.team), row.team.code.is("x")) })], /reads "team\.code", which is restricted/);
    });

    it("some() deeper than one relation", () => {
      reject([rules("task", { read: (row, $) => row.project.team.members.some((m) => m.userId.is($.viewer.id)) })], /∃project\.team\.members\(userId=viewer\.id\) reaches the viewer through more than one relation.*Read it through the parent instead: \$\.canRead\(row\.project\), with the membership in "project"'s read rule/);
      reject(
        [rules("org", { read: (row, $) => row.teams.some((t) => t.members.some((m) => m.user.memberships.some((x) => x.userId.is($.viewer.id)))) })],
        /∃members\(∃user\.memberships\(userId=viewer\.id\)\) reaches the viewer through more than one relation.*explicit group instead: \$\.group\(name, row\.id\)/,
      );
    });

    it("some() over related rows that names no viewer", () => {
      reject([rules("project", { read: (row, $) => $.and($.authenticated, row.tasks.some((task) => task.status.is("open"))) })], /∃tasks\(status="open"\) is a condition on related rows that names no viewer/);
    });

    it("$.not of anything but a membership, an explicit group, a claim or the row's own columns", () => {
      reject([rules("member", { read: (row, $) => $.and($.authenticated, $.not($.canRead(row.team))) })], /\$\.not\(canRead\(team\)\) isn't supported; \$\.not applies to a viewer-side membership/);
      reject([rules("member", { read: (row, $) => $.not($.public) })], /\$\.not\(public\) isn't supported/);
      reject([rules("project", { read: (row, $) => $.and($.authenticated, $.not(row.tasks.some((task) => task.status.is("open")))) })], /\$\.not\(∃tasks\(status="open"\)\) isn't supported/);
      const denied = build([rules("org", { read: (row, $) => $.and($.not($.group("orgAdmins", row.id)), $.not($.claim(staffClaim))) })]).plan.models.org!.read;
      expect(denied).toEqual([{ atoms: [{ type: "deny", token: { type: "id", kind: "orgAdmins" } }, { type: "deny", token: { type: "claim", name: "staff" } }, { type: "authenticated" }] }]);
    });

    it("a branch without a viewer condition", () => {
      reject([rules("project", { read: (row) => row.published })], /read rule of "project" has no viewer condition \(published=true\)/);
    });

    it("explicit groups anchored past the row", () => {
      reject([rules("project", { read: (row, $) => $.group("orgAdmins", row.team.orgId) })], /\$\.group\("orgAdmins", row\.team\.orgId\) anchors the group at a related row's field/);
    });
  });
});
