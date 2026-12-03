import { describe, expect, expectTypeOf, it } from "vitest";
import {
  createSchema,
  diffSnapshots,
  generateId,
  model,
  newUuid,
  schemaSnapshot,
  t,
  type ForwardRelations,
  type InferSchema,
  type Insert,
  type InverseRelations,
  type Row,
  type Update,
} from "@clientdb/schema";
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

  it("records forward and inverse relations, and the cascading ones from onDelete", () => {
    expect(issuesSchema.meta.issue.forward.team).toMatchObject({ fk: "teamId", target: "team", nullable: false, onDelete: "restrict", eager: false });
    expect(issuesSchema.meta.issue.forward.assignee).toMatchObject({ nullable: true, onDelete: "setNull" });
    expect(issuesSchema.meta.team.inverse.issues).toMatchObject({ source: "issue", fk: "teamId", onDelete: "restrict" });
    expect(issuesSchema.meta.comment.cascadingParents.map((relation) => relation.name)).toEqual(["issue"]);
    expect(issuesSchema.meta.issue.cascadingChildren.map((relation) => relation.source)).toEqual(["comment"]);
    expect(issuesSchema.meta.issue.cascadingParents).toEqual([]);
  });

  it("allows several cascading parents, nullable ones included", () => {
    const team = model({ name: t.string() });
    const user = model({ name: t.string() });
    const membership = model({
      team: t.belongsTo("team", { inverse: "members", onDelete: "cascade" }),
      user: t.belongsTo("user", { inverse: "memberships", onDelete: "cascade" }),
      invitedBy: t.belongsTo("user", { inverse: "invites", onDelete: "cascade" }).nullable(),
    });
    const built = createSchema({ team, user, membership });
    expect(built.meta.membership.cascadingParents.map((relation) => relation.name)).toEqual(["team", "user", "invitedBy"]);
    expect(built.meta.user.cascadingChildren.map((relation) => relation.name)).toEqual(["memberships", "invites"]);
    // Defaults: setNull when nullable, restrict otherwise.
    const plain = createSchema({ team, user, membership: model({ team: t.belongsTo("team", { inverse: "members" }), user: t.belongsTo("user", { inverse: "memberships" }).nullable() }) });
    expect(plain.meta.membership.forward.team!.onDelete).toBe("restrict");
    expect(plain.meta.membership.forward.user!.onDelete).toBe("setNull");
    expect(plain.meta.membership.cascadingParents).toEqual([]);
  });

  it("loads lazily by default, by id, unique fields and foreign keys", () => {
    expect(agencySchema.meta.comment.load).toBe("lazy");
    expect(agencySchema.meta.task.load).toBe("eager");
    expect(createSchema({ a: model({}) }).meta.a.load).toBe("lazy");
    expect(agencySchema.meta.comment.loadKeys).toEqual(["id", "taskId", "authorId"]);
    expect(issuesSchema.meta.comment.loadKeys).toEqual(["id", "issueId"]);
    const user = model({ email: t.string().unique(), name: t.string() });
    const post = model({ author: t.belongsTo("user", { inverse: "posts" }), slug: t.string().unique() });
    const built = createSchema({ user, post });
    expect(built.meta.user.loadKeys).toEqual(["id", "email"]);
    expect(built.meta.post.loadKeys).toEqual(["id", "slug", "authorId"]);
  });

  it("refuses load modes other than eager and lazy", () => {
    expect(() => model({}, { load: "partial" as never })).toThrow(/load takes "eager" or "lazy"/);
  });

  it("produces stable hashes and diffs snapshots", () => {
    const v1 = createSchema({ a: model({ name: t.string() }) });
    const v1Again = createSchema({ a: model({ name: t.string() }) });
    const v2 = createSchema({ a: model({ name: t.string().nullable(), priority: t.number().default(0) }), b: model({}) });
    expect(v1.hash).toBe(v1Again.hash);
    expect(v1.hash).not.toBe(v2.hash);
    expect(diffSnapshots(schemaSnapshot(v1), schemaSnapshot(v2))).toEqual([
      { kind: "changeField", model: "a", field: "name" },
      { kind: "addField", model: "a", field: "priority" },
      { kind: "addModel", model: "b" },
    ]);
  });

  it("hashes load, onDelete and eager for clients, but not into the stored shape migrations compare", () => {
    const build = (load: "eager" | "lazy", onDelete: "restrict" | "cascade", eager = false) => {
      const parent = model({});
      const child = model({ parent: t.belongsTo("parent", { inverse: "children", onDelete, eager }) }, { load });
      return createSchema({ parent, child });
    };
    const base = build("eager", "restrict");
    expect(build("eager", "restrict", true).meta.child.forward.parent!.eager).toBe(true);
    for (const changed of [build("lazy", "restrict"), build("eager", "cascade"), build("eager", "restrict", true)]) {
      expect(changed.hash).not.toBe(base.hash);
      expect(changed.meta.child.hash).not.toBe(base.meta.child.hash);
      expect(changed.meta.child.shapeHash).toBe(base.meta.child.shapeHash);
      expect(diffSnapshots(schemaSnapshot(base), schemaSnapshot(changed))).toEqual([]);
    }
  });

  it("generates time-ordered UUIDv7 ids", () => {
    const ids = Array.from({ length: 1000 }, generateId);
    expect(new Set(ids).size).toBe(1000);
    expect([...ids].sort()).toEqual(ids);
    expect(ids[0]).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });
});

describe("t.belongsTo", () => {
  const team = model({ name: t.string() });

  it("adds the key column in the relation's position, the relation and its inverse", () => {
    const issue = model({
      title: t.string(),
      team: t.belongsTo("team", { inverse: "issues" }),
      reviewer: t.belongsTo("team", { inverse: "reviews", foreignKey: "reviewingTeam" }).nullable(),
      done: t.boolean(),
    });
    const s = createSchema({ team, issue });
    expect(s.meta.issue.fieldNames).toEqual(["id", "title", "teamId", "reviewingTeam", "done"]);
    expect(s.meta.issue.forward.team).toMatchObject({ fk: "teamId", target: "team", nullable: false, onDelete: "restrict" });
    expect(s.meta.issue.forward.reviewer).toMatchObject({ fk: "reviewingTeam", nullable: true, onDelete: "setNull" });
    expect(s.meta.team.inverse.reviews).toMatchObject({ source: "issue", fk: "reviewingTeam" });
    expect(s.edges.map((edge) => [edge.as, edge.fk])).toEqual([
      ["team", "teamId"],
      ["reviewer", "reviewingTeam"],
    ]);
    expectTypeOf<Row<typeof s, "issue">>().toEqualTypeOf<{ id: string; title: string; teamId: string; reviewingTeam: string | null; done: boolean }>();
    expectTypeOf<ForwardRelations<typeof s, "issue">>().toEqualTypeOf<{
      team: { target: "team"; nullable: false; fk: "teamId" };
      reviewer: { target: "team"; nullable: true; fk: "reviewingTeam" };
    }>();
    expectTypeOf<keyof InverseRelations<typeof s, "team">>().toEqualTypeOf<"issues" | "reviews">();
  });

  it("refuses mistakes visible in one model, on the property and at runtime", () => {
    const typeOnly = () => {
      model({
        // @ts-expect-error owned is gone: cascades come from onDelete
        team: t.belongsTo("team", { inverse: "issues", owned: true }),
      });
      model({
        // @ts-expect-error setNull needs a nullable relation
        team: t.belongsTo("team", { inverse: "issues", onDelete: "setNull" }),
      });
      model({
        teamId: t.uuid(),
        // @ts-expect-error the key column is written as well
        team: t.belongsTo("team", { inverse: "issues" }),
      });
      model({
        // @ts-expect-error onDelete takes restrict, setNull or cascade
        team: t.belongsTo("team", { inverse: "issues", onDelete: "delete" }),
      });
    };
    expect(typeof typeOnly).toBe("function");
    expect(() => model({ team: t.belongsTo("team", { inverse: "issues", onDelete: "setNull" }) } as never)).toThrow(/"setNull" but isn't nullable/);
    expect(() => model({ teamId: t.uuid(), team: t.belongsTo("team", { inverse: "issues" }) } as never)).toThrow(/"teamId" is the key column of "team"/);
    expect(() => model({ team: t.belongsTo("team", { inverse: "issues", onDelete: "delete" as never }) } as never)).toThrow(/takes onDelete "restrict", "setNull" or "cascade"/);
  });

  it("refuses mistakes across models in createSchema, on the model's key and at runtime", () => {
    const issue = model({ team: t.belongsTo("team", { inverse: "issues" }) });
    const typo = model({ team: t.belongsTo("teem", { inverse: "issues" }) });
    const collides = model({ team: t.belongsTo("team", { inverse: "name" }) });
    const twice = model({ team: t.belongsTo("team", { inverse: "issues" }), other: t.belongsTo("team", { inverse: "issues", foreignKey: "otherTeam" }) });
    createSchema({ team, issue });
    const typeOnly = () => {
      // @ts-expect-error unknown target model
      createSchema({ team, typo });
      // @ts-expect-error the inverse collides with a field of the target
      createSchema({ team, collides });
      // @ts-expect-error two relations add the same inverse
      createSchema({ team, twice });
      // @ts-expect-error unknown viewer model
      createSchema({ team }, { viewer: "member" });
    };
    expect(typeof typeOnly).toBe("function");
    expect(() => createSchema({ team, typo } as never)).toThrow(/typo.team belongs to "teem", which is not a model of this schema/);
    expect(() => createSchema({ team, collides } as never)).toThrow(/inverse "name" on "team" collides/);
    expect(() => createSchema({ team, twice } as never)).toThrow(/inverse "issues" on "team" collides/);
    expect(() => createSchema({ team, user: { name: "user" } } as never)).toThrow(/"user" is not a model/);
  });

  it("stores eager in the relation's metadata", () => {
    const issue = model({ team: t.belongsTo("team", { inverse: "issues", eager: true }) });
    expect(createSchema({ team, issue }).edges[0]!.eager).toBe(true);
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

  it("names the schema type with InferSchema", () => {
    const builtSchema = createSchema({ note: model({ title: t.string() }) });
    interface NotesSchema extends InferSchema<typeof builtSchema> {}
    const notesSchema: NotesSchema = builtSchema;
    expectTypeOf<Row<NotesSchema, "note">>().toEqualTypeOf<{ id: string; title: string }>();
    expect(notesSchema.meta.note.fieldNames).toEqual(["id", "title"]);
  });

  it("defaults the viewer to the user model", () => {
    expect(createSchema({ user: model({}) }).viewer).toBe("user");
    expect(createSchema({ member: model({}) }).viewer).toBeNull();
    expect(createSchema({ user: model({}), member: model({}) }, { viewer: "member" }).viewer).toBe("member");
    expect(() => createSchema({ user: model({}, { serverOnly: true }) }, { viewer: "user" })).toThrow(/can't be serverOnly/);
  });
});

describe("ids", () => {
  it("are implicit: every model gets a UUIDv7 id unless it declares one", () => {
    const s = createSchema({ note: model({ title: t.string() }) });
    expect(s.meta.note.fieldNames).toEqual(["id", "title"]);
    expect(s.meta.note.fields.id).toMatchObject({ kind: "id" });
    expectTypeOf<Row<typeof s, "note">>().toEqualTypeOf<{ id: string; title: string }>();
    expectTypeOf<Insert<typeof s, "note">>().toEqualTypeOf<{ title: string; id?: string }>();
  });

  it("are declared with .id(), only on the field named id", () => {
    const named = createSchema({ note: model({ id: t.uuid().id(), title: t.string() }) });
    const implicit = createSchema({ note: model({ title: t.string() }) });
    expect(named.hash).toBe(implicit.hash);
    // @ts-expect-error: the id field must be declared with .id()
    expect(() => model({ id: t.string() })).toThrow(/declare the id with \.id\(\)/);
    // @ts-expect-error: .id() only goes on the field named id
    expect(() => model({ code: t.string().id() })).toThrow(/"code": \.id\(\) only goes on the field named id/);
  });

  it("take a prefix: t.uuid({ prefix }).id() makes ids such as pay_<UUIDv7>", () => {
    const payment = model({ id: t.uuid({ prefix: "pay" }).id(), amount: t.decimal() });
    const s = createSchema({ payment });
    expect(s.meta.payment.fields.id).toMatchObject({ kind: "id", prefix: "pay" });
    expect(newUuid(s.meta.payment.fields.id!, { newId: () => "0193" })).toBe("pay_0193");
    expect(s.hash).not.toBe(createSchema({ payment: model({ amount: t.decimal() }) }).hash);
    expect(s.meta.payment.shapeHash).toBe(createSchema({ payment: model({ amount: t.decimal() }) }).meta.payment.shapeHash);
    expect(() => t.uuid({ prefix: "pay_" })).toThrow(/letters and digits/);
  });
});

describe("field options", () => {
  const payment = model({
    invoiceNumber: t.number().generated(),
    amount: t.decimal(),
    reference: t.string().unique(),
    note: t.string().nullable(),
  });
  const s = createSchema({ payment });

  it("t.decimal() is a string", () => {
    expect(s.meta.payment.fields.amount).toMatchObject({ kind: "decimal" });
    expectTypeOf<Row<typeof s, "payment">["amount"]>().toEqualTypeOf<string>();
  });

  it(".unique() indexes the field and makes it a load key", () => {
    expect(s.meta.payment.fields.reference).toMatchObject({ unique: true });
    expect(s.meta.payment.indexes).toContainEqual(["reference"]);
    expect(s.meta.payment.loadKeys).toEqual(["id", "reference"]);
    expect(s.meta.payment.shapeHash).not.toBe(createSchema({ payment: model({ invoiceNumber: t.number().generated(), amount: t.decimal(), reference: t.string(), note: t.string().nullable() }) }).meta.payment.shapeHash);
  });

  it(".generated() is null until the database fills it in, and never written by clients", () => {
    expect(s.meta.payment.generatedFields).toEqual(["invoiceNumber"]);
    expectTypeOf<Row<typeof s, "payment">["invoiceNumber"]>().toEqualTypeOf<number | null>();
    expectTypeOf<Insert<typeof s, "payment">>().toEqualTypeOf<{ amount: string; reference: string; note?: string | null; id?: string }>();
    expectTypeOf<keyof Update<typeof s, "payment">>().toEqualTypeOf<"amount" | "reference" | "note">();
    // @ts-expect-error: a generated field has no default
    t.number().generated().default(1);
    // @ts-expect-error: a field with a default can't be generated
    expect(() => model({ count: t.number().default(0).generated() } as never)).toThrow(/generated by the database, so it can't have a default/);
  });
});
