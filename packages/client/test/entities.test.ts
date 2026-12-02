import { describe, expect, expectTypeOf, it } from "vitest";
import { createDatabaseClient, type Collection, type EntitiesOf } from "@clientdb/client";
import { createSchema, model, t } from "@clientdb/schema";

const user = model({ name: t.string() });
const teamMember = model({ user: t.belongsTo("user", { inverse: "memberships" }), role: t.enum(["member", "admin"]) });
const license = model({ assignee: t.belongsTo("teamMember", { inverse: "licenses" }).nullable(), plan: t.string(), key: t.string().restricted() });
const auditEntry = model({ message: t.string() }, { serverOnly: true });
const schema = createSchema({ user, teamMember, license, auditEntry });
type Schema = typeof schema;

type DB = EntitiesOf<Schema>;

describe("EntitiesOf", () => {
  it("keys every client model by its PascalCase name, leaving serverOnly models out", () => {
    expectTypeOf<keyof DB>().toEqualTypeOf<"User" | "TeamMember" | "License">();
  });

  it("gives each entity its fields, relations and methods, with restricted fields possibly undefined", () => {
    expectTypeOf<DB["License"]["plan"]>().toEqualTypeOf<string>();
    expectTypeOf<DB["License"]["key"]>().toEqualTypeOf<string | undefined>();
    expectTypeOf<DB["License"]["assignee"]>().toEqualTypeOf<DB["TeamMember"] | null>();
    expectTypeOf<DB["TeamMember"]["role"]>().toEqualTypeOf<"member" | "admin">();
    expectTypeOf<DB["TeamMember"]["licenses"]>().toEqualTypeOf<Collection<DB["License"]>>();
    expectTypeOf<DB["User"]["memberships"]>().toEqualTypeOf<Collection<DB["TeamMember"]>>();
    expectTypeOf<DB["License"]>().toHaveProperty("update");
  });

  it("is the type the client's accessors return", () => {
    const db = createDatabaseClient({ schema, network: false });
    const alice = db.user.create({ name: "Alice" });
    const member = db.teamMember.create({ userId: alice.id, role: "admin" });
    const seat: DB["License"] = db.license.create({ assigneeId: member.id, plan: "pro", key: "KEY" });
    expectTypeOf(db.teamMember.get(member.id)).toEqualTypeOf<DB["TeamMember"] | undefined>();
    expect(seat.assignee?.user.name).toBe("Alice");
  });
});
