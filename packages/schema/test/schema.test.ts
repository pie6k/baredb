import { describe, expect, expectTypeOf, it } from "vitest";
import { diffSnapshots, generateId, model, schema, schemaSnapshot, t, type Insert, type InverseRelations, type ForwardRelations, type Row, type Update } from "@clientdb/schema";
import { agencySchema, issuesSchema, type IssuesSchema } from "@clientdb/fixtures";

describe("schema runtime metadata", () => {
  it("orders fields with id first and auto-indexes foreign keys", () => {
    const issue = issuesSchema.meta.issue;
    expect(issue.fieldNames[0]).toBe("id");
    expect(issue.fieldIndex.title).toBe(issue.fieldNames.indexOf("title"));
    expect(issue.indexes).toEqual(expect.arrayContaining([["teamId"], ["assigneeId"], ["teamId", "updatedAt"]]));
  });

  it("adds archive fields to archivable models", () => {
    expect(issuesSchema.meta.issue.fieldNames).toEqual(expect.arrayContaining(["archivedAt", "archivedBy"]));
    expect(issuesSchema.meta.issue.archivable).toBe(true);
    expect(issuesSchema.meta.comment.archivable).toBe(false);
  });

  it("records forward, inverse and ownership relations", () => {
    expect(issuesSchema.meta.issue.forward.team).toMatchObject({ fk: "teamId", target: "team", nullable: false, owned: false, onDelete: "restrict" });
    expect(issuesSchema.meta.issue.forward.assignee).toMatchObject({ nullable: true, onDelete: "setNull" });
    expect(issuesSchema.meta.team.inverse.issues).toMatchObject({ source: "issue", fk: "teamId" });
    expect(issuesSchema.meta.comment.owner).toMatchObject({ target: "issue", owned: true, onDelete: "cascade" });
    expect(issuesSchema.meta.issue.ownedChildren.map((c) => c.source)).toEqual(["comment"]);
  });

  it("refuses onDelete next to owned, which always cascades", () => {
    const parent = model("parent", { id: t.id() });
    const child = model("child", { id: t.id(), parentId: t.uuid() });
    // @ts-expect-error owned relations take no onDelete
    expect(() => schema({ parent, child }, (r) => [r.belongsTo(child, "parentId", parent, { as: "parent", inverse: "children", owned: true, onDelete: "restrict" })])).toThrow(
      /always cascade; remove onDelete: "restrict"/,
    );
  });

  it("refuses the removed owned: { inheritAccess } form", () => {
    const parent = model("parent", { id: t.id() });
    const child = model("child", { id: t.id(), parentId: t.uuid() });
    expect(() =>
      schema({ parent, child }, (r) => [r.belongsTo(child, "parentId", parent, { as: "parent", inverse: "children", owned: { inheritAccess: false } as never })]),
    ).toThrow(/was removed; use `owned: true`/);
  });

  it("rejects relation names that collide with fields or other relations at runtime", () => {
    const a = model("a", { id: t.id(), bId: t.uuid(), name: t.string() });
    const b = model("b", { id: t.id() });
    expect(() =>
      schema({ a, b }, (r) => [r.belongsTo(a, "bId", b, { as: "name", inverse: "as" })] as never),
    ).toThrow(/collides/);
    expect(() =>
      schema({ a, b }, (r) => [r.belongsTo(a, "bId", b, { as: "b", inverse: "as" }), r.belongsTo(a, "bId", b, { as: "b2", inverse: "as" })] as never),
    ).toThrow(/inverse "as" on "b" collides/);
  });

  it("makes every relation's foreign key a load key of a partial model", () => {
    expect(agencySchema.meta.comment.load).toBe("partial");
    expect(agencySchema.meta.comment.loadKeys).toEqual(["taskId", "authorId"]);
    expect(issuesSchema.meta.comment.loadKeys).toEqual(["issueId"]);
    expect(agencySchema.meta.task.loadKeys).toEqual([]);
  });

  it("rejects partial models without a relation to load by, and the 0.3 `{ partial: [...] }` shape", () => {
    expect(() => schema({ a: model("a", { id: t.id() }, { load: "partial" }) })).toThrow(/no relation to a parent/);
    expect(() => model("a", { id: t.id(), bId: t.uuid() }, { load: { partial: ["bId"] } as never })).toThrow(/replaced by `load: "partial"`/);
  });

  it("rejects owned relations on nullable foreign keys", () => {
    const a = model("a", { id: t.id(), bId: t.uuid().nullable() });
    const b = model("b", { id: t.id() });
    expect(() => schema({ a, b }, (r) => [r.belongsTo(a, "bId", b, { as: "b", inverse: "as", owned: true as never })])).toThrow(/non-null/);
  });

  it("produces stable hashes and diffs snapshots", () => {
    const v1 = schema({ a: model("a", { id: t.id(), name: t.string() }) });
    const v1Again = schema({ a: model("a", { id: t.id(), name: t.string() }) });
    const v2 = schema({ a: model("a", { id: t.id(), name: t.string().nullable(), priority: t.number().default(0) }), b: model("b", { id: t.id() }) });
    expect(v1.hash).toBe(v1Again.hash);
    expect(v1.hash).not.toBe(v2.hash);
    expect(diffSnapshots(schemaSnapshot(v1), schemaSnapshot(v2))).toEqual([
      { kind: "changeField", model: "a", field: "name" },
      { kind: "addField", model: "a", field: "priority" },
      { kind: "addModel", model: "b" },
    ]);
  });

  it("hashes load and onDelete for clients, but not into the stored shape migrations compare", () => {
    const build = (load: "eager" | "partial", onDelete: "restrict" | "cascade") => {
      const parent = model("parent", { id: t.id() });
      const child = model("child", { id: t.id(), parentId: t.uuid() }, { load });
      return schema({ parent, child }, (r) => [r.belongsTo(child, "parentId", parent, { as: "parent", inverse: "children", onDelete })]);
    };
    const base = build("eager", "restrict");
    for (const changed of [build("partial", "restrict"), build("eager", "cascade")]) {
      expect(changed.hash).not.toBe(base.hash);
      expect(changed.meta.child.hash).not.toBe(base.meta.child.hash);
      expect(changed.meta.child.shapeHash).toBe(base.meta.child.shapeHash);
      expect(diffSnapshots(schemaSnapshot(base), schemaSnapshot(changed))).toEqual([]);
    }
    // Snapshots stored before 0.4 have no `shapeHash`; their `hash` was the shape hash.
    const legacy = schemaSnapshot(base);
    const stored = { ...legacy, models: Object.fromEntries(Object.entries(legacy.models).map(([k, m]) => [k, { hash: m.shapeHash!, fieldHashes: m.fieldHashes, fields: m.fields }])) };
    expect(diffSnapshots(stored, schemaSnapshot(build("partial", "cascade")))).toEqual([]);
  });

  it("generates time-ordered UUIDv7 ids", () => {
    const ids = Array.from({ length: 1000 }, generateId);
    expect(new Set(ids).size).toBe(1000);
    expect([...ids].sort()).toEqual(ids);
    expect(ids[0]).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });
});

describe("schema types", () => {
  it("infers rows, inserts and updates", () => {
    type IssueRow = Row<IssuesSchema, "issue">;
    expectTypeOf<IssueRow["title"]>().toEqualTypeOf<string>();
    expectTypeOf<IssueRow["assigneeId"]>().toEqualTypeOf<string | null>();
    expectTypeOf<IssueRow["archivedAt"]>().toEqualTypeOf<number | null>();
    type IssueInsert = Insert<IssuesSchema, "issue">;
    expectTypeOf<IssueInsert>().toMatchTypeOf<{ teamId: string; title: string }>();
    expectTypeOf<{ teamId: string; title: string }>().toMatchTypeOf<IssueInsert>();
    expectTypeOf<Update<IssuesSchema, "issue">>().not.toHaveProperty("id");
  });

  it("infers forward and inverse relations with nullability", () => {
    expectTypeOf<ForwardRelations<IssuesSchema, "issue">["team"]>().toEqualTypeOf<{ target: "team"; nullable: false; fk: "teamId" }>();
    expectTypeOf<ForwardRelations<IssuesSchema, "issue">["assignee"]["nullable"]>().toEqualTypeOf<true>();
    expectTypeOf<InverseRelations<IssuesSchema, "team">>().toHaveProperty("issues");
    expectTypeOf<InverseRelations<IssuesSchema, "team">>().toHaveProperty("members");
  });

  it("rejects invalid edges at compile time", () => {
    const a = model("a", { id: t.id(), bId: t.uuid(), name: t.string(), count: t.number(), maybeB: t.uuid().nullable() });
    const b = model("b", { id: t.id() });
    const other = model("other", { id: t.id() });
    // Valid baseline.
    schema({ a, b }, (r) => [r.belongsTo(a, "bId", b, { as: "b", inverse: "as" })]);
    // The invalid cases below are type-level only; they would also throw at runtime.
    const typeOnly = () => {
    // @ts-expect-error unknown foreign key field
    schema({ a, b }, (r) => [r.belongsTo(a, "nope", b, { as: "b", inverse: "as" })]);
    // @ts-expect-error foreign key must be a string field
    schema({ a, b }, (r) => [r.belongsTo(a, "count", b, { as: "b", inverse: "as" })]);
    // @ts-expect-error target model is not part of this schema
    schema({ a, b }, (r) => [r.belongsTo(a, "bId", other, { as: "b", inverse: "as" })]);
    // @ts-expect-error relation name collides with a field
    schema({ a, b }, (r) => [r.belongsTo(a, "bId", b, { as: "name", inverse: "as" })]);
    // @ts-expect-error two inverses with the same name on b
    schema({ a, b }, (r) => [r.belongsTo(a, "bId", b, { as: "b", inverse: "as" }), r.belongsTo(a, "maybeB", b, { as: "b2", inverse: "as" })]);
    // @ts-expect-error owned requires a non-null foreign key
    schema({ a, b }, (r) => [r.belongsTo(a, "maybeB", b, { as: "b", inverse: "as", owned: true })]);
    // @ts-expect-error schema keys must match model names
    schema({ x: a, b });
    };
    expect(typeof typeOnly).toBe("function");
  });
});

describe("relation names", () => {
  it("default `as` to the foreign key without Id, and require it otherwise", () => {
    const team = model("team", { id: t.id() });
    const issue = model("issue", { id: t.id(), teamId: t.uuid(), owner: t.uuid() });
    const s = schema({ team, issue }, (r) => [r.belongsTo(issue, "teamId", team, { inverse: "issues" })]);
    expect(s.meta.issue.forward.team).toMatchObject({ fk: "teamId", target: "team" });
    expectTypeOf<keyof ForwardRelations<typeof s, "issue">>().toEqualTypeOf<"team">();
    const comment = model("comment", { id: t.id(), issueId: t.uuid() });
    const owned = schema({ issue, comment }, (r) => [r.belongsTo(comment, "issueId", issue, { inverse: "comments", owned: true })]);
    expect(owned.meta.comment.owner).toMatchObject({ name: "issue", owned: true });
    expectTypeOf<(typeof owned)["edges"][0]["owned"]>().toEqualTypeOf<true>();
    // @ts-expect-error "owner" isn't named …Id, so it has no default `as`
    expect(() => schema({ team, issue }, (r) => [r.belongsTo(issue, "owner", team, { inverse: "owned" })])).toThrow(/pass `as`/);
  });
});

describe("ids", () => {
  it("are implicit: every model gets id: t.id() unless it declares one", () => {
    const note = model("note", { title: t.string() });
    const s = schema({ note });
    expect(s.meta.note.fieldNames).toEqual(["id", "title"]);
    expect(s.meta.note.fields.id).toMatchObject({ kind: "id" });
    expectTypeOf<Row<typeof s, "note">>().toEqualTypeOf<{ id: string; title: string }>();
    expectTypeOf<Insert<typeof s, "note">>().toEqualTypeOf<{ title: string; id?: string }>();
    expect(() => model("bad", { id: t.string() } as never)).toThrow(/"id" must be t.id\(\)/);
  });
});

