import { describe, expect, it } from "vitest";
import {
  AUTHENTICATED_TOKEN,
  PUBLIC_TOKEN,
  accessPlan,
  claimToken,
  effectiveTokens,
  evaluateRows,
  holdsOwnFacts,
  isReader,
  readers,
  rowTokens,
  sessionTokens,
  type AccessRow,
  type AccessRowSource,
  type Atom,
  type ModelAccess,
  type Term,
} from "@clientdb/core";

/** Rows by model, in insertion order. */
function source(tables: Record<string, readonly AccessRow[]>): AccessRowSource {
  const byId = Object.fromEntries(Object.entries(tables).map(([model, rows]) => [model, new Map(rows.map((row) => [String(row.id), row]))]));
  return { rows: (model) => byId[model]?.values() ?? [], get: (model, id) => byId[model]?.get(id) };
}

const term = (...atoms: Atom[]): Term => ({ atoms });
const owner: Atom = { type: "token", kind: "user", column: "ownerId" };
const member: Atom = { type: "id", kind: "team.member" };
const teamMember: Atom = { type: "fkToken", kind: "team.member", column: "teamId" };
const toTeam: Atom = { type: "edge", relation: "team", column: "teamId", model: "team" };
const toParent: Atom = { type: "edge", relation: "parent", column: "parentId", model: "issue" };
const published: Atom = { type: "local", condition: { type: "eq", field: "published", value: true } };
const staff: Atom = { type: "claim", name: "staff" };

const plan = (models: Record<string, ModelAccess>) => accessPlan(models);
const viewer = (id: string | null, ...tokens: string[]) => ({ id, tokens: new Set([...sessionTokens(id), ...tokens]) });

describe("access plan", () => {
  it("names tokens by kind and value", () => {
    const access = plan({ issue: { read: [term(owner), term(teamMember), term(staff), term({ type: "public" })], fields: { note: [term({ type: "token", kind: "user", column: "assigneeId" })] } } });
    expect(rowTokens(access, "issue", { id: "i1", ownerId: "u1", teamId: "t1", assigneeId: null })).toEqual(["user|u1", "team.member|t1", "claim:staff|*", PUBLIC_TOKEN]);
    expect(rowTokens(access, "issue", { id: "i1", ownerId: "u1", teamId: "t1", assigneeId: "u2" })).toContain("user|u2");
    expect(sessionTokens("u1", { staff: true })).toEqual([PUBLIC_TOKEN, AUTHENTICATED_TOKEN, "user|u1", claimToken("staff")]);
    expect(sessionTokens("u1", { currentTeam: "t1" })).toEqual([PUBLIC_TOKEN, AUTHENTICATED_TOKEN, "user|u1", "claim:currentTeam|t1"]);
    expect(sessionTokens(null)).toEqual([PUBLIC_TOKEN]);
  });

  it("hashes the plan stably", () => {
    const models = { team: { read: [term(member)], fields: {} } };
    expect(plan(models).hash).toBe(plan({ team: { fields: {}, read: [term(member)] } }).hash);
    expect(plan(models).hash).not.toBe(plan({ team: { read: [term(staff)], fields: {} } }).hash);
  });

  it("is a least fixpoint: data cycles through edges don't keep each other visible", () => {
    const access = plan({ issue: { read: [term(toParent), term(owner)], fields: {} } });
    const cycle = source({ issue: [{ id: "a", parentId: "b", ownerId: "u2" }, { id: "b", parentId: "a", ownerId: "u2" }] });
    expect([...evaluateRows(access, cycle, viewer("u1")).rows.issue!]).toEqual([]);
    const rooted = source({ issue: [{ id: "a", parentId: "b", ownerId: "u2" }, { id: "b", parentId: "a", ownerId: "u2" }, { id: "c", parentId: "a", ownerId: "u2" }] });
    expect([...evaluateRows(access, rooted, viewer("u2")).rows.issue!].sort()).toEqual(["a", "b", "c"]);
    const chain = source({ issue: [{ id: "c", parentId: "b", ownerId: "u2" }, { id: "b", parentId: "a", ownerId: "u2" }, { id: "a", parentId: null, ownerId: "u1" }] });
    expect([...evaluateRows(access, chain, viewer("u1")).rows.issue!].sort()).toEqual(["a", "b", "c"]);
  });

  it("checks local conditions, parent conditions, claims and denies", () => {
    const access = plan({
      team: { read: [term(member)], fields: {} },
      issue: {
        read: [
          term(published, toTeam),
          term(toTeam, { type: "parent", relation: "team", column: "teamId", model: "team", condition: { type: "eq", field: "ownerId", value: { viewerId: true } } }),
          term(staff, { type: "deny", token: teamMember }),
        ],
        fields: {},
      },
    });
    const rows = source({
      team: [{ id: "t1", ownerId: "u9" }, { id: "t2", ownerId: "u1" }],
      issue: [
        { id: "i1", teamId: "t1", published: true },
        { id: "i2", teamId: "t1", published: false },
        { id: "i3", teamId: "t2", published: false },
      ],
    });
    const memberOfBoth = viewer("u1", "team.member|t1", "team.member|t2");
    expect([...evaluateRows(access, rows, memberOfBoth).rows.issue!]).toEqual(["i1", "i3"]);
    expect([...evaluateRows(access, rows, viewer("u2", claimToken("staff"))).rows.issue!]).toEqual(["i1", "i2", "i3"]);
    expect([...evaluateRows(access, rows, viewer("u2", claimToken("staff"), "team.member|t1")).rows.issue!]).toEqual(["i1", "i3"]);
  });

  it("marks rows held only through an absent parent as pending, and their dependents too", () => {
    const access = plan({ team: { read: [term(member)], fields: {} }, issue: { read: [term(toTeam), term(toParent)], fields: {} } });
    const rows = source({
      team: [{ id: "t1" }],
      issue: [
        { id: "i1", teamId: "gone", parentId: null },
        { id: "i2", teamId: "t1", parentId: "i1" },
        { id: "i3", teamId: "gone", parentId: "i1" },
        { id: "i4", teamId: "gone", parentId: null },
      ],
    });
    expect(evaluateRows(access, rows, viewer("u1")).pending.size).toBe(0);
    expect([...evaluateRows(access, rows, viewer("u1")).rows.issue!]).toEqual([]);
    const staged = evaluateRows(access, rows, viewer("u1"), { absentParentPasses: true });
    expect([...staged.rows.issue!]).toEqual(["i1", "i2", "i3", "i4"]);
    expect([...staged.pending].sort()).toEqual(["issue:i1", "issue:i2", "issue:i3", "issue:i4"]);
    const withTeam = evaluateRows(access, rows, viewer("u1", "team.member|t1"), { absentParentPasses: true });
    expect([...withTeam.pending].sort()).toEqual(["issue:i1", "issue:i3", "issue:i4"]);
    expect(withTeam.rows.issue!.has("i2")).toBe(true);
    const some = evaluateRows(access, rows, viewer("u1"), { absentParentPasses: (model, id) => model === "issue" && id === "i1" });
    expect([...some.rows.issue!]).toEqual(["i1", "i2", "i3"]);
    expect([...some.pending].sort()).toEqual(["issue:i1", "issue:i2", "issue:i3"]);
  });

  it("evaluates restricted fields of visible rows", () => {
    const access = plan({
      team: { read: [term(member)], fields: {} },
      issue: { read: [term(toTeam), term(owner)], fields: { note: [term({ type: "token", kind: "user", column: "assigneeId" }), term(toTeam, { type: "parent", relation: "team", column: "teamId", model: "team", condition: { type: "eq", field: "plan", value: "pro" } })] } },
    });
    const rows = source({
      team: [{ id: "t1", plan: "pro" }, { id: "t2", plan: "free" }],
      issue: [
        { id: "i1", teamId: "t1", ownerId: "u1", assigneeId: null },
        { id: "i2", teamId: "t2", ownerId: "u1", assigneeId: "u1" },
        { id: "i3", teamId: "t2", ownerId: "u1", assigneeId: null },
      ],
    });
    const fields = evaluateRows(access, rows, viewer("u1")).fields.issue!;
    expect([...fields.keys()]).toEqual(["i2"]);
    const withTeams = evaluateRows(access, rows, viewer("u1", "team.member|t1", "team.member|t2")).fields.issue!;
    expect([...withTeams.entries()].map(([id, set]) => [id, [...set]])).toEqual([
      ["i1", ["note"]],
      ["i2", ["note"]],
    ]);
  });

  it("lists exact readers: edges expand into the parent's readers, denies must be missing, cycles add nothing", () => {
    const access = plan({
      team: { read: [term(member), term(staff)], fields: {} },
      issue: {
        read: [
          term(published, toTeam),
          term(owner, { type: "deny", token: teamMember }),
          term(toParent),
          term(toTeam, { type: "parent", relation: "team", column: "teamId", model: "team", condition: { type: "ne", field: "ownerId", value: { viewerId: true } } }),
        ],
        fields: {},
      },
    });
    const rows = source({
      team: [{ id: "t1", ownerId: "u9" }],
      issue: [
        { id: "a", teamId: "t1", parentId: "b", ownerId: "u1", published: true },
        { id: "b", teamId: "t1", parentId: "a", ownerId: "u2", published: false },
      ],
    });
    const forA = readers(access, access.models.issue!.read, rows, rows.get("issue", "a")!);
    expect(forA).toEqual([
      ["team.member|t1"],
      ["claim:staff|*"],
      ["!team.member|t1", "user|u1"],
      ["!team.member|t1", "user|u2"],
      ["!user|u9", "authenticated|*", "team.member|t1"],
      ["!user|u9", "authenticated|*", "claim:staff|*"],
    ]);
    expect(isReader(forA, new Set(["user|u1"]))).toBe(true);
    expect(isReader(forA, new Set(["user|u1", "team.member|t9"]))).toBe(true);
    expect(isReader(forA, new Set(["user|u9", "authenticated|*", "claim:staff|*"]))).toBe(true);
    expect(isReader(forA, new Set(["user|u3"]))).toBe(false);
    expect(readers(access, [term(published, toTeam)], rows, rows.get("issue", "b")!)).toEqual([]);
  });

  it("holds own facts with edges and parent conditions counted as satisfied", () => {
    const terms = [term(published, toTeam), term(owner, { type: "deny", token: teamMember })];
    expect(holdsOwnFacts(terms, { id: "i", published: true, teamId: "t1" }, new Set())).toBe(true);
    expect(holdsOwnFacts(terms, { id: "i", published: true, teamId: null }, new Set())).toBe(false);
    expect(holdsOwnFacts(terms, { id: "i", published: false, teamId: "t1", ownerId: "u1" }, new Set(["user|u1"]))).toBe(true);
    expect(holdsOwnFacts(terms, { id: "i", published: false, teamId: "t1", ownerId: "u1" }, new Set(["user|u1", "team.member|t1"]))).toBe(false);
  });

  it("over-approximates readers with effective tokens through edges", () => {
    const access = plan({
      team: { read: [term(member), term(owner)], fields: {} },
      issue: { read: [term(published, toTeam), term(staff), term({ type: "token", kind: "user", column: "assigneeId" })], fields: {} },
    });
    const rows = source({ team: [{ id: "t1", ownerId: "u1" }], issue: [{ id: "i1", teamId: "t1", published: true, assigneeId: null }] });
    expect([...effectiveTokens(access, rows, "issue", rows.get("issue", "i1")!)]).toEqual(["team.member|t1", "user|u1", "claim:staff|*"]);
    expect([...effectiveTokens(access, rows, "issue", { id: "i2", teamId: "t1", published: false, assigneeId: "u2" })]).toEqual(["claim:staff|*", "user|u2"]);
  });
});
