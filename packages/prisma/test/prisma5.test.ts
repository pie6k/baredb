import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { datamodelSubset, fromPrisma, prismaMapping, type DmmfDatamodelLike } from "@clientdb/prisma";
import { isPrisma5Datamodel, nativeTypes } from "../src/prisma5";

/** What `prisma generate` passed the generator for one schema, under Prisma 5.22 and 7.10 (datamodel and source). */
const input = (version: 5 | 7) => JSON.parse(readFileSync(new URL(`./fixtures/generator-input-prisma${version}.json`, import.meta.url), "utf8")) as { datamodel: string; dmmf: { datamodel: DmmfDatamodelLike } };

describe("Prisma 5's generator input", () => {
  const prisma5 = input(5);
  const prisma7 = input(7);

  it("is told apart from Prisma 6 and 7's by its fields' missing nativeType", () => {
    expect(isPrisma5Datamodel(prisma5.dmmf.datamodel)).toBe(true);
    expect(isPrisma5Datamodel(prisma7.dmmf.datamodel)).toBe(false);
  });

  it("gives the same datamodel subset as Prisma 7's for the same schema: native types from the source, defaults with their arguments", () => {
    const fromPrisma5 = datamodelSubset(prisma5.dmmf.datamodel, { schema: prisma5.datamodel });
    expect(fromPrisma5).toEqual(datamodelSubset(prisma7.dmmf.datamodel));
    const account = fromPrisma5.models.find((model) => model.name === "Account")!;
    const field = (name: string) => account.fields.find((candidate) => candidate.name === name)!;
    expect(field("id").nativeType).toEqual(["Uuid", []]);
    expect(field("id").default).toEqual({ name: "uuid", args: [4] });
    expect(field("balance").nativeType).toEqual(["Decimal", ["12", "2"]]);
    expect(field("createdAt").nativeType).toEqual(["Timestamptz", ["3"]]);
    // Neither a string default nor a comment that looks like an attribute counts.
    expect(field("name").nativeType).toBeNull();
    expect(field("email").nativeType).toEqual(["VarChar", ["320"]]);
  });

  it("builds the same schema and table mapping as Prisma 7's", () => {
    const options = { syncAuthModels: ["Account"], omit: { Account: ["token" as const] }, models: { Account: { load: "eager" as const } } };
    const schema5 = fromPrisma(datamodelSubset(prisma5.dmmf.datamodel, { schema: prisma5.datamodel }), options as never);
    const schema7 = fromPrisma(datamodelSubset(prisma7.dmmf.datamodel), options as never);
    expect(Object.keys(schema5.meta)).toEqual(Object.keys(schema7.meta));
    const mapping5 = prismaMapping(datamodelSubset(prisma5.dmmf.datamodel, { schema: prisma5.datamodel }), schema5);
    expect(mapping5).toEqual(prismaMapping(datamodelSubset(prisma7.dmmf.datamodel), schema7));
    expect(mapping5.models.account!.columns.id!.sqlType).toBe("uuid");
    expect(mapping5.models.post!.columns.accountId!.sqlType).toBe("uuid");
    expect(mapping5.models.post!.columns.title!.sqlType).toBe("varchar");
  });

  it("without the schema's source, says how to get native types instead of guessing", () => {
    expect(() => datamodelSubset(prisma5.dmmf.datamodel)).toThrow(/Prisma 5's DMMF, which has no @db\.\* native types.*generator/);
  });

  it("reads @db attributes past comments, strings and block attributes", () => {
    const types = nativeTypes(`
      model A {
        id   String @id @db.Uuid // @db.Text
        note String @default("@db.VarChar(3)") /// @db.Text
        url  String @default("http://x") @db.VarChar(20)
        @@index([note]) // @db.Uuid
      }
      view B {
        id String @id @db.Char(8)
      }
    `);
    expect([...types.get("A")!]).toEqual([
      ["id", ["Uuid", []]],
      ["url", ["VarChar", ["20"]]],
    ]);
    expect([...types.get("B")!]).toEqual([["id", ["Char", ["8"]]]]);
  });
});
