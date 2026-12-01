import { describe, expect, it } from "vitest";
import { agencySchema, issuesSchema } from "@clientdb/fixtures";
import { exportSchema, schemaFromIR } from "@clientdb/schema";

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
});
