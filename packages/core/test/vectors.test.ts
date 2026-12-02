import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { schemaFromIR, type SchemaIR } from "@clientdb/schema";
import { checkVector, normalize, type Vector } from "@clientdb/core";

const spec = new URL("../../../spec/", import.meta.url);
const schemas = new Map<string, ReturnType<typeof schemaFromIR>>();
const schemaFor = (file: string) => {
  let s = schemas.get(file);
  if (!s) schemas.set(file, (s = schemaFromIR(JSON.parse(readFileSync(new URL(`schemas/${file}`, spec), "utf8")) as SchemaIR)));
  return s;
};

describe("conformance vectors (spec/vectors)", () => {
  const files = readdirSync(new URL("vectors/", spec)).filter((f) => f.endsWith(".json"));
  it("has vectors", () => expect(files.length).toBeGreaterThan(30));
  for (const file of files) {
    it(file, () => {
      const vector = JSON.parse(readFileSync(new URL(`vectors/${file}`, spec), "utf8")) as Vector;
      const mismatch = checkVector(schemaFor(vector.schema), vector);
      if (mismatch) expect(normalize(mismatch.actual), `step ${mismatch.step} (${vector.steps[mismatch.step]!.do})`).toEqual(normalize(mismatch.expected));
    });
  }
});
