import { describe, expect, it } from "vitest";
import { fromPrisma } from "@clientdb/prisma";
import { scalar } from "./invoices";
import { prismaModels as datamodel } from "./sharekit/generated/clientdb";

const NOT_SECRET = { Team: ["logoObjectKey"], UploadFile: ["objectKey"] } as const;
const SECRETS = { TeamInvite: ["tokenHash"], Upload: ["uploadTokenHash", "ipHash"] } as const;
const base = { omit: SECRETS, notSecret: NOT_SECRET } as const;

/** What can't sync in schema.prisma itself, one problem per field, each fixed by omitting the field (or excluding Line). */
const documents = {
  models: [
    {
      name: "Doc",
      dbName: null,
      primaryKey: null,
      fields: [
        { ...scalar, name: "id", type: "String", isId: true },
        { ...scalar, name: "body", type: "Bytes" },
        { ...scalar, name: "code", type: "String", hasDefaultValue: true, default: { name: "auto", args: [] } },
        { ...scalar, name: "state", kind: "enum", type: "State" },
        { ...scalar, name: "lines", kind: "object", type: "Line", isList: true, relationName: "DocToLine", relationFromFields: [], relationToFields: [] },
      ],
    },
    {
      name: "Line",
      dbName: null,
      primaryKey: null,
      fields: [
        { ...scalar, name: "id", type: "String", isId: true },
        { ...scalar, name: "docId", type: "String" },
        { ...scalar, name: "docRev", type: "Int" },
        { ...scalar, name: "doc", kind: "object", type: "Doc", relationName: "DocToLine", relationFromFields: ["docId", "docRev"], relationToFields: ["id", "rev"] },
      ],
    },
  ],
  enums: [{ name: "State", dbName: null, values: [{ name: "OPEN", dbName: "open" }] }],
} as const;

describe("fromPrisma refuses in types what it refuses at startup", () => {
  it("checks a datamodel passed without options: secret-looking columns need a decision", () => {
    // @ts-expect-error Team.logoObjectKey, TeamInvite.tokenHash and others are undecided
    expect(() => fromPrisma(datamodel)).toThrow(/look secret/);
  });

  it("refuses a viewer that doesn't sync", () => {
    // @ts-expect-error "Upload" is not a synced model
    expect(() => fromPrisma(datamodel, { ...base, sync: ["Team", "User"], omit: {}, notSecret: { Team: ["logoObjectKey"] }, viewer: "Upload" })).toThrow('viewer: "Upload" is not a synced model');
  });

  it("refuses notSecret fields the model doesn't have, at startup as in types", () => {
    // @ts-expect-error Team has no field "nope"
    expect(() => fromPrisma(datamodel, { ...base, notSecret: { ...NOT_SECRET, Team: ["logoObjectKey", "nope"] } })).toThrow('notSecret: Team has no field "nope"');
  });

  it("names each field of schema.prisma that can't sync until it is omitted", () => {
    // @ts-expect-error Doc.body: Bytes fields cannot sync; add it to `omit`
    expect(() => fromPrisma(documents)).toThrow("Doc.body: Bytes fields cannot sync; add it to `omit`");
    // @ts-expect-error Doc.code: @default(auto()) is computed by the database
    expect(() => fromPrisma(documents, { omit: { Doc: ["body"] } })).toThrow("Doc.code: @default(auto()) is computed by the database");
    // @ts-expect-error Enum State: @map on enum values is not supported
    expect(() => fromPrisma(documents, { omit: { Doc: ["body", "code"] } })).toThrow("Enum State: @map on enum values is not supported");
    // @ts-expect-error Line.doc: composite foreign keys are not supported
    expect(() => fromPrisma(documents, { omit: { Doc: ["body", "code", "state"] } })).toThrow("Line.doc: composite foreign keys are not supported");
    expect(Object.keys(fromPrisma(documents, { omit: { Doc: ["body", "code", "state"] }, exclude: ["Line"] }).models)).toEqual(["doc"]);
  });
});
