import { readFile } from "node:fs/promises";
import { expectTypeOf } from "expect-type";
import { describe, expect, it } from "vitest";
import { storageOf, type ClientRow, type Insert, type Row } from "@clientdb/schema";
import { clientdbPrismaModels, fromPrisma, prismaMapping, prismaTriggersSql } from "@clientdb/prisma";
import { prismaModels as datamodel } from "./sharekit/generated/clientdb";
import { invoices } from "./invoices";
import { sharekitSchema, type SharekitSchema } from "./sharekit/sharekit";

/** ShareKit's columns that look secret but are storage keys. */
const NOT_SECRET = { Team: ["logoObjectKey"], UploadFile: ["objectKey"] } as const;
const SECRETS = { TeamInvite: ["tokenHash"], Upload: ["uploadTokenHash", "ipHash"] } as const;

describe("fromPrisma (ShareKit schema)", () => {
  it("infers rows from schema.prisma: ids, nullability, enums, BigInt, DateTime, lists", () => {
    type Team = Row<SharekitSchema, "team">;
    expectTypeOf<Team["id"]>().toEqualTypeOf<string>();
    expectTypeOf<Team["plan"]>().toEqualTypeOf<"FREE">();
    expectTypeOf<Team["storageUsedBytes"]>().toEqualTypeOf<number>();
    expectTypeOf<Team["disabledAt"]>().toEqualTypeOf<number | null>();
    expectTypeOf<Team["logoObjectKey"]>().toEqualTypeOf<string | null>();
    expectTypeOf<Row<SharekitSchema, "uploadLink">["allowedMimeTypes"]>().toEqualTypeOf<string[]>();
    expectTypeOf<Row<SharekitSchema, "uploadLink">["maxFileSizeBytes"]>().toEqualTypeOf<number | null>();
    expectTypeOf<Row<SharekitSchema, "teamMember">["role"]>().toEqualTypeOf<"OWNER" | "ADMIN" | "MEMBER">();
    // Composite and non-`id` primary keys get a derived `id`.
    expectTypeOf<Row<SharekitSchema, "uploadLinkSubscriber">>().toEqualTypeOf<{ id: string; linkId: string; memberId: string; createdAt: number }>();
    expectTypeOf<Row<SharekitSchema, "notificationSettings">["userId"]>().toEqualTypeOf<string>();
  });

  it("infers inserts from defaults and @updatedAt", () => {
    type NewLink = Insert<SharekitSchema, "uploadLink">;
    expectTypeOf<NewLink>().toHaveProperty("teamId").toEqualTypeOf<string>();
    // Columns with defaults (@default, @updatedAt) and nullable ones are optional.
    const link: NewLink = { teamId: "t", slug: "s", title: "x" };
    void link;
    // @ts-expect-error title is required
    const missing: NewLink = { teamId: "t", slug: "s" };
    void missing;
  });

  it("drops excluded models and omitted fields from the types", () => {
    expectTypeOf<keyof SharekitSchema["models"]>().toEqualTypeOf<
      | "user"
      | "team"
      | "teamSlugRedirect"
      | "teamMember"
      | "teamInvite"
      | "uploadLink"
      | "uploadLinkSubscriber"
      | "upload"
      | "uploadFile"
      | "notificationSettings"
      | "notification"
    >();
    expectTypeOf<Row<SharekitSchema, "teamInvite">>().not.toHaveProperty("tokenHash");
    expectTypeOf<Row<SharekitSchema, "upload">>().not.toHaveProperty("uploadTokenHash");
    // @ts-expect-error Prisma model names only
    expect(() => fromPrisma(datamodel, { exclude: ["Nope"] })).toThrow(/unknown model/);
    // @ts-expect-error fields of the named model only
    expect(() => fromPrisma(datamodel, { omit: { Team: ["tokenHash"] } })).toThrow(/no field/);
    // @ts-expect-error owned takes Model.relation keys
    expect(() => fromPrisma(datamodel, { owned: ["UploadFile.uploadId"] })).toThrow(/unknown relation/);
  });

  it("derives relations, inverses, ownership and onDelete from foreign keys", () => {
    const meta = sharekitSchema.meta;
    expect(meta.teamMember.forward.team).toMatchObject({ fk: "teamId", target: "team", onDelete: "cascade", nullable: false });
    expect(meta.team.inverse.members).toMatchObject({ source: "teamMember", fk: "teamId" });
    expect(meta.user.inverse.teamMemberships).toMatchObject({ source: "teamMember", fk: "userId" });
    expect(meta.upload.forward.link).toMatchObject({ fk: "linkId", target: "uploadLink", nullable: true, onDelete: "setNull" });
    expect(meta.uploadFile.owner).toMatchObject({ name: "upload", target: "upload", owned: true });
    // Relations into excluded models are dropped; the FK stays a plain field.
    expect(meta.notification.forward.email).toBeUndefined();
    expect(meta.notification.fields.emailId).toMatchObject({ kind: "uuid", nullable: true });
    expect(meta.uploadLinkSubscriber.idFrom).toEqual(["linkId", "memberId"]);
    expect(meta.notificationSettings.idFrom).toEqual(["userId"]);
    expect(meta.team.updatedAtFields).toEqual(["updatedAt"]);
    expect(meta.user.fields.id).toMatchObject({ kind: "id" });
    expect(meta.team.fields.plan).toMatchObject({ kind: "enum", values: ["FREE"], hasDefault: true, defaultValue: "FREE" });
  });

  it("maps models onto Prisma's tables and native column types, carried by the schema for createEngine", () => {
    const mapping = prismaMapping(datamodel, sharekitSchema);
    expect(storageOf(sharekitSchema)).toEqual(mapping);
    expect(JSON.stringify(sharekitSchema)).not.toContain("clientdb_revision_id_seq");
    expect(mapping.models.team).toMatchObject({ table: "Team", key: ["id"], updatedAt: ["updatedAt"] });
    expect(mapping.models.team!.columns.id).toEqual({ column: "id", sqlType: "uuid", conversion: "plain" });
    expect(mapping.models.team!.columns.plan).toEqual({ column: "plan", sqlType: '"TeamPlan"', conversion: "plain" });
    expect(mapping.models.team!.columns.storageUsedBytes).toEqual({ column: "storageUsedBytes", sqlType: "int8", conversion: "bigint" });
    expect(mapping.models.team!.columns.createdAt).toEqual({ column: "createdAt", sqlType: "timestamptz", conversion: "timestamp" });
    expect(mapping.models.uploadLink!.columns.allowedMimeTypes).toEqual({ column: "allowedMimeTypes", sqlType: "text[]", conversion: "plain" });
    expect(mapping.models.uploadLinkSubscriber).toMatchObject({ key: ["linkId", "memberId"] });
    expect(mapping.models.uploadLinkSubscriber!.columns.id).toBeUndefined();
    expect(mapping.revSequence).toBe("clientdb_revision_id_seq");
    // Omitted columns that are required without a default make a model impossible to insert through clientdb.
    expect(mapping.models.teamInvite!.requiredOmitted).toEqual(["tokenHash"]);
    expect(mapping.models.upload!.requiredOmitted).toEqual(["uploadTokenHash"]);
    expect(mapping.models.team!.requiredOmitted).toEqual([]);
  });

  it("refuses secret-looking columns until each is omitted or allowed, and excludes auth models by default", () => {
    // @ts-expect-error the type names the undecided columns
    expect(() => fromPrisma(datamodel, { omit: { TeamInvite: ["tokenHash"], Upload: ["uploadTokenHash", "ipHash"] } })).toThrow(
      /Team\.logoObjectKey, UploadFile\.objectKey look secret .*Add each to `omit` .* or to `notSecret`/,
    );
    const schema = fromPrisma(datamodel, { omit: { TeamInvite: ["tokenHash"], Upload: ["uploadTokenHash", "ipHash"] }, notSecret: NOT_SECRET });
    expect(Object.keys(schema.meta)).not.toContain("session");
    expect(Object.keys(schema.meta)).not.toContain("account");
    expect("objectKey" in schema.meta.uploadFile.fields).toBe(true);
    // Auth models come back only when included, and then their secrets need a decision too.
    // @ts-expect-error Account.password and the tokens are undecided
    expect(() => fromPrisma(datamodel, { include: ["Account"], omit: { TeamInvite: ["tokenHash"], Upload: ["uploadTokenHash", "ipHash"] }, notSecret: NOT_SECRET })).toThrow(/Account\.accessToken/);
  });

  it("keeps serverOnly models for rules, skips their secret check, and hides them from clients", () => {
    // TeamInvite's tokenHash needs no decision: the model never syncs.
    const schema = fromPrisma(datamodel, { serverOnly: ["TeamInvite"], omit: { Upload: ["uploadTokenHash", "ipHash"] }, notSecret: NOT_SECRET });
    expect(schema.meta.teamInvite.serverOnly).toBe(true);
    expect(schema.meta.team.serverOnly).toBe(false);
    expect("tokenHash" in schema.meta.teamInvite.fields).toBe(true);
    expectTypeOf<typeof schema.models.teamInvite.serverOnly>().toEqualTypeOf<true>();
    expectTypeOf<typeof schema.models.team.serverOnly>().toEqualTypeOf<false>();
    expect(() => fromPrisma(datamodel, { serverOnly: ["TeamInvite"], exclude: ["TeamInvite"], omit: SECRETS, notSecret: NOT_SECRET })).toThrow(/also excluded/);
  });

  it("keeps columns marked `/// @clientdb.omit` in schema.prisma off clients, in types and at runtime", () => {
    const field = <const N extends string, const Doc extends string | null = null>(name: N, documentation: Doc = null as Doc) =>
      ({ ...datamodel.models[0]!.fields[0]!, name, isId: name === "id", hasDefaultValue: false, default: null, documentation }) as const;
    const models = {
      models: [{ name: "Note", dbName: null, primaryKey: null, fields: [field("id"), field("body"), field("apiToken", "@clientdb.omit")] }],
      enums: [],
    } as const;
    const schema = fromPrisma(models);
    expect(Object.keys(schema.meta.note.fields)).toEqual(["id", "body"]);
    expectTypeOf<"apiToken" extends keyof Row<typeof schema, "note"> ? true : false>().toEqualTypeOf<false>();
  });

  it("restricts the fields listed in `restricted`, which also decides secret-looking names", () => {
    expect(sharekitSchema.meta.upload.restrictedFields).toEqual(["uploaderEmail"]);
    expectTypeOf<ClientRow<SharekitSchema, "upload">["uploaderEmail"]>().toEqualTypeOf<string | null | undefined>();
    expectTypeOf<ClientRow<SharekitSchema, "upload">["status"]>().toEqualTypeOf<"PENDING" | "COMPLETE" | "ABORTED">();
    const schema = fromPrisma(datamodel, { omit: { TeamInvite: ["tokenHash"], Upload: ["uploadTokenHash", "ipHash"] }, notSecret: { Team: ["logoObjectKey"] }, restricted: { UploadFile: ["objectKey"] } });
    expect(schema.meta.uploadFile.restrictedFields).toEqual(["objectKey"]);
    expect(() => fromPrisma(datamodel, { omit: SECRETS, notSecret: NOT_SECRET, restricted: { Upload: ["teamId"] } })).toThrow('restricted: Upload.teamId is the key of the relation "team"; only plain fields can be restricted');
    expect(() => fromPrisma(datamodel, { omit: SECRETS, notSecret: NOT_SECRET, restricted: { Upload: ["ipHash"] } })).toThrow("restricted: Upload.ipHash is also omitted");
    // @ts-expect-error fields of the named model only
    expect(() => fromPrisma(datamodel, { omit: SECRETS, notSecret: NOT_SECRET, restricted: { Upload: ["nope"] } })).toThrow('restricted: Upload has no field "nope"');
  });

  it("refuses owned relations whose Prisma onDelete isn't Cascade", () => {
    const restrict = {
      ...datamodel,
      models: datamodel.models.map((m) =>
        m.name !== "UploadFile" ? m : { ...m, fields: m.fields.map((f) => (f.name === "upload" ? { ...f, relationOnDelete: "Restrict" } : f)) },
      ),
    };
    expect(() => fromPrisma(restrict as unknown as typeof datamodel, { omit: SECRETS, notSecret: NOT_SECRET, owned: ["UploadFile.upload"] })).toThrow(
      /owned: UploadFile\.upload .* onDelete: Restrict\. Add onDelete: Cascade/,
    );
  });

  it("rejects what cannot sync, with actionable errors", () => {
    expect(() => fromPrisma(datamodel, { omit: SECRETS, notSecret: NOT_SECRET, owned: ["Upload.link"] })).toThrow(/non-null foreign key/);
    expect(() => fromPrisma(datamodel, { notSecret: NOT_SECRET, omit: { ...SECRETS, UploadLinkSubscriber: ["linkId"] } })).toThrow(/primary key/);
    const autoincrement = {
      models: [{ name: "Counter", dbName: null, primaryKey: null, fields: [{ ...datamodel.models[0]!.fields[0]!, type: "Int", default: { name: "autoincrement", args: [] }, hasDefaultValue: true }] }],
      enums: [],
    } as const;
    expect(() => fromPrisma(autoincrement)).toThrow(/only String ids/);
  });

  it("maps Decimal to t.decimal(), @unique to .unique(), and autoincrement() / dbgenerated() to .generated()", () => {
    const schema = fromPrisma(invoices);
    const meta = schema.meta.invoice;
    expect(meta.fields.number).toMatchObject({ kind: "number", generated: true, hasDefault: false });
    expect(meta.fields.reference).toMatchObject({ kind: "string", generated: true });
    expect(meta.fields.total).toMatchObject({ kind: "decimal" });
    expect(meta.fields.code).toMatchObject({ unique: true });
    expect(meta.loadKeys).toEqual(["id", "code"]);
    expect(meta.load).toBe("lazy");
    type Invoice = Row<typeof schema, "invoice">;
    expectTypeOf<Invoice["number"]>().toEqualTypeOf<number | null>();
    expectTypeOf<Invoice["total"]>().toEqualTypeOf<string>();
    expectTypeOf<Insert<typeof schema, "invoice">>().toEqualTypeOf<{ total: string; code: string; id?: string }>();
  });

  it("ships the engine tables as Prisma models (the fixture embeds the current snippet)", async () => {
    const fixture = await readFile(new URL("./sharekit/schema.prisma", import.meta.url), "utf8");
    expect(fixture.endsWith(clientdbPrismaModels())).toBe(true);
    expect(datamodel.models.filter((m) => m.dbName?.startsWith("clientdb_")).length).toBe(11);
  });

  it("generates capture triggers for every app table (composite keys joined with |), skipping engine tables", () => {
    const sql = prismaTriggersSql(datamodel);
    expect(sql).toContain(`CREATE TRIGGER clientdb_capture_update AFTER UPDATE ON "UploadLink" REFERENCING NEW TABLE AS clientdb_new`);
    expect(sql).toContain(`SELECT 'uploadLinkSubscriber', "linkId"::text || '|' || "memberId"::text FROM clientdb_new`);
    expect(sql).toContain(`IF current_setting('clientdb.writer', true) = 'engine' THEN RETURN NULL; END IF;`);
    expect(sql).not.toContain("clientdb_outbox");
  });
});

describe("clientdb-prisma triggers", () => {
  it("finds triggers.sql from the generator block's output, or its default output without one", async () => {
    const { mkdtempSync, mkdirSync, writeFileSync } = await import("node:fs");
    const { join } = await import("node:path");
    const { tmpdir } = await import("node:os");
    const { findTriggersSql } = await import("../src/triggersCli");
    const project = mkdtempSync(join(tmpdir(), "clientdb-triggers-"));
    mkdirSync(join(project, "prisma"));
    writeFileSync(join(project, "prisma/schema.prisma"), 'generator clientdb {\n  provider = "clientdb-prisma"\n}\n');
    expect(findTriggersSql([], project)).toBe(join(project, "prisma/generated/clientdb/triggers.sql"));
    writeFileSync(join(project, "prisma/schema.prisma"), 'generator clientdb {\n  provider = "clientdb-prisma"\n  output   = "../src/generated/clientdb"\n}\n');
    expect(findTriggersSql([], project)).toBe(join(project, "src/generated/clientdb/triggers.sql"));
    expect(findTriggersSql(["--generated", "out"], project)).toBe(join(project, "out/triggers.sql"));
  });
});
