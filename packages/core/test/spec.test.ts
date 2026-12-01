import { readdirSync, readFileSync } from "node:fs";
import Ajv2020 from "ajv/dist/2020.js";
import { describe, expect, it } from "vitest";

const spec = new URL("../../../spec/", import.meta.url);
const json = (path: string) => JSON.parse(readFileSync(new URL(path, spec), "utf8"));

export function specValidator() {
  const ajv = new Ajv2020({ allErrors: true, strict: false });
  ajv.addSchema(json("protocol.schema.json"), "protocol.schema.json");
  ajv.addSchema(json("schema-ir.schema.json"), "schema-ir.schema.json");
  ajv.addSchema(json("vector.schema.json"), "vector.schema.json");
  return ajv;
}

describe("spec files validate against their JSON Schemas", () => {
  const ajv = specValidator();
  for (const file of readdirSync(new URL("schemas/", spec))) {
    it(`schemas/${file}`, () => {
      const ok = ajv.validate("schema-ir.schema.json", json(`schemas/${file}`));
      expect(ok, ajv.errorsText()).toBe(true);
    });
  }
  it("every vector", () => {
    for (const file of readdirSync(new URL("vectors/", spec))) {
      const ok = ajv.validate("vector.schema.json", json(`vectors/${file}`));
      expect(ok, `${file}: ${ajv.errorsText()}`).toBe(true);
    }
  });
});
