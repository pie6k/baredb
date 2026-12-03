import { describe, expect, it } from "vitest";
import { agencySchema, issuesSchema } from "@clientdb/fixtures";
import { createSchema, exportSchema, model, schemaFromIR, t } from "@clientdb/schema";

describe("schema IR", () => {
  for (const [name, s] of [["issues", issuesSchema], ["agency", agencySchema]] as const) {
    it(`round-trips ${name} with identical hashes, field order and relations`, () => {
      const ir = exportSchema(s);
      const back = schemaFromIR(JSON.parse(JSON.stringify(ir)));
      expect(back.hash).toBe(s.hash);
      for (const meta of Object.values(s.meta)) {
        const other = back.meta[meta.name]!;
        expect(other.fieldNames).toEqual(meta.fieldNames);
        expect(other.hash).toBe(meta.hash);
        expect(other.forward).toEqual(meta.forward);
        expect(other.load).toEqual(meta.load);
        expect(other.archivable).toEqual(meta.archivable);
      }
      expect(exportSchema(back)).toEqual(ir);
    });
  }

  it("exports portable defaults", () => {
    const issue = exportSchema(issuesSchema).models.find((m) => m.name === "issue")!;
    expect(issue.fields.find((f) => f.name === "updatedAt")!.default).toEqual({ kind: "now" });
    expect(issue.fields.find((f) => f.name === "hidden")!.default).toEqual({ kind: "value", value: false });
    expect(issue.fields[0]).toMatchObject({ name: "id", kind: "id", default: null });
  });

  it("is version 2: load keys, unique, generated, prefixes, decimals and eager relations round-trip", () => {
    const subscription = model({ id: t.uuid({ prefix: "sub" }).id(), code: t.string().unique() }, { load: "eager" });
    const payment = model({
      id: t.uuid({ prefix: "pay" }).id(),
      subscription: t.belongsTo("subscription", { inverse: "payments", eager: true }),
      invoiceNumber: t.number().generated(),
      amount: t.decimal(),
      receipt: t.uuid({ prefix: "rcpt" }).defaultUuid(),
    });
    const built = createSchema({ subscription, payment });
    const ir = exportSchema(built);
    expect(ir.version).toBe(2);
    const exported = ir.models.find((m) => m.name === "payment")!;
    expect(exported).toMatchObject({ load: "lazy", loadKeys: ["id", "subscriptionId"] });
    expect(exported.fields.map((f) => [f.name, f.kind, f.unique, f.generated, f.prefix])).toEqual([
      ["id", "id", false, false, "pay"],
      ["subscriptionId", "uuid", false, false, undefined],
      ["invoiceNumber", "number", false, true, undefined],
      ["amount", "decimal", false, false, undefined],
      ["receipt", "uuid", false, false, "rcpt"],
    ]);
    expect(ir.models.find((m) => m.name === "subscription")!.loadKeys).toEqual(["id", "code"]);
    expect(ir.relations[0]).toMatchObject({ child: "payment", as: "subscription", eager: true });
    const back = schemaFromIR(JSON.parse(JSON.stringify(ir)));
    expect(back.hash).toBe(built.hash);
    expect(exportSchema(back)).toEqual(ir);
  });

  it("round-trips relations marked mayBeUnreadable", () => {
    const user = model({ name: t.string() });
    const team = model({ owner: t.belongsTo("user", { inverse: "ownedTeams" }).mayBeUnreadable() });
    const ir = exportSchema(createSchema({ user, team }));
    expect(ir.relations[0]).toMatchObject({ child: "team", as: "owner", mayBeUnreadable: true });
    const back = schemaFromIR(JSON.parse(JSON.stringify(ir)));
    expect(back.meta.team!.forward.owner!.mayBeUnreadable).toBe(true);
    expect(exportSchema(back)).toEqual(ir);
  });
});
