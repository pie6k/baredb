import { describe, expect, expectTypeOf, it } from "vitest";
import { createDatabaseClient, Model } from "@clientdb/client";
import { createSchema, exportSchema, model, schemaFromIR, t } from "@clientdb/schema";

const user = model({ name: t.string() });
const team = model({ name: t.string() });
const membership = model(
  {
    user: t.belongsTo("user", { inverse: "memberships" }),
    team: t.belongsTo("team", { inverse: "memberships" }),
  },
  { serverOnly: true },
);
const serverOnlySchema = createSchema({ user, team, membership });

describe("serverOnly models", () => {
  it("have no accessor, no relations and no model class on the client", () => {
    const db = createDatabaseClient({ schema: serverOnlySchema, network: false });
    expect("membership" in db).toBe(false);
    const created = db.team.create({ name: "Core" });
    expect("memberships" in created).toBe(false);
    expect(() => Model(serverOnlySchema, "membership" as never)).toThrow(/serverOnly/);

    expectTypeOf(db).not.toHaveProperty("membership");
    expectTypeOf(created).not.toHaveProperty("memberships");
  });

  it("are flagged in the IR and survive a round trip", () => {
    const ir = exportSchema(serverOnlySchema);
    expect(ir.models.find((m) => m.name === "membership")!.serverOnly).toBe(true);
    expect(ir.models.find((m) => m.name === "team")!.serverOnly).toBe(false);
    expect(schemaFromIR(ir).meta.membership!.serverOnly).toBe(true);
  });
});

describe("the viewer model", () => {
  it("comes from the schema (the user model by default) and types db.$viewer", () => {
    const db = createDatabaseClient({ schema: serverOnlySchema, network: false });
    expect(serverOnlySchema.viewer).toBe("user");
    expectTypeOf(db.$viewer).toEqualTypeOf<NonNullable<ReturnType<typeof db.user.get>> | null>();
    expectTypeOf<NonNullable<typeof db.$viewer>["name"]>().toEqualTypeOf<string>();

    const named = createSchema({ member: model({ email: t.string() }), team }, { viewer: "member" });
    expect(named.viewer).toBe("member");
    const memberDb = createDatabaseClient({ schema: named, network: false });
    expectTypeOf<NonNullable<typeof memberDb.$viewer>["email"]>().toEqualTypeOf<string>();
  });
});
