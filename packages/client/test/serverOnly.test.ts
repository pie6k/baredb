import { describe, expect, expectTypeOf, it } from "vitest";
import { createDatabaseClient, Model } from "@clientdb/client";
import { exportSchema, model, schema, schemaFromIR, t } from "@clientdb/schema";

const user = model("user", { id: t.id(), name: t.string() });
const team = model("team", { id: t.id(), name: t.string() });
const membership = model("membership", { id: t.id(), userId: t.uuid(), teamId: t.uuid() }, { serverOnly: true });
const serverOnlySchema = schema({ user, team, membership }, (relations) => [
  relations.belongsTo(membership, "userId", user, { as: "user", inverse: "memberships" }),
  relations.belongsTo(membership, "teamId", team, { as: "team", inverse: "memberships" }),
]);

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

  it("refuse the removed spellings (and onDemand, now lazy)", () => {
    expect(() => model("draft", { id: t.id() }, { load: "local" } as never)).toThrow(/serverOnly: true/);
    expect(() => model("log", { id: t.id() }, { sync: false } as never)).toThrow(/replaced by `serverOnly: true`/);
    expect(() => model("audit", { id: t.id() }, { load: "onDemand" } as never)).toThrow(/use `load: "lazy"`/);
    expect(() => createDatabaseClient({ schema: serverOnlySchema, sync: false } as never)).toThrow(/renamed to `network: false`/);
  });
});

describe("the viewer model", () => {
  it("comes from the schema (the user model by default) and types db.$viewer", () => {
    const db = createDatabaseClient({ schema: serverOnlySchema, network: false });
    expect(serverOnlySchema.viewer).toBe("user");
    expectTypeOf(db.$viewer).toEqualTypeOf<NonNullable<ReturnType<typeof db.user.get>> | null>();
    expectTypeOf<NonNullable<typeof db.$viewer>["name"]>().toEqualTypeOf<string>();

    const named = schema({ member: model("member", { id: t.id(), email: t.string() }), team }, undefined, { viewer: "member" });
    expect(named.viewer).toBe("member");
    const memberDb = createDatabaseClient({ schema: named, network: false });
    expectTypeOf<NonNullable<typeof memberDb.$viewer>["email"]>().toEqualTypeOf<string>();
  });
});
