import { expectTypeOf } from "expect-type";
import { describe, expect, it } from "vitest";
import { exportSchema, storageOf, type ClientRow, type Insert, type Row, type UniqueKeysOf } from "@clientdb/schema";
import type { EntitiesOf } from "@clientdb/client";
import { fromPrisma, prismaMapping, type FromPrismaOptions } from "@clientdb/prisma";
import { prismaModels as datamodel } from "./sharekit/generated/clientdb";
import { invoices, ledger } from "./invoices";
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
    // @ts-expect-error options are exclude, include, serverOnly, omit, notSecret, viewer and models
    expect(() => fromPrisma(datamodel, { omit: SECRETS, notSecret: NOT_SECRET, owned: ["UploadFile.upload"] })).toThrow('fromPrisma: unknown option "owned"');
  });

  it("derives relations, inverses, onDelete and cascades from foreign keys", () => {
    const meta = sharekitSchema.meta;
    expect(meta.teamMember.forward.team).toMatchObject({ fk: "teamId", target: "team", onDelete: "cascade", nullable: false });
    expect(meta.team.inverse.members).toMatchObject({ source: "teamMember", fk: "teamId" });
    expect(meta.user.inverse.teamMemberships).toMatchObject({ source: "teamMember", fk: "userId" });
    expect(meta.upload.forward.link).toMatchObject({ fk: "linkId", target: "uploadLink", nullable: true, onDelete: "setNull" });
    expect(meta.uploadFile.cascadingParents.map((relation) => relation.name)).toEqual(["upload", "team"]);
    expect(meta.upload.cascadingChildren.map((relation) => relation.source)).toContain("uploadFile");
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
    expect(mapping.models.team).toMatchObject({ table: "Team", key: ["id"], updatedAt: ["updatedAt"] });
    expect(mapping.models.team!.columns.id).toEqual({ column: "id", sqlType: "uuid", conversion: "plain" });
    expect(mapping.models.team!.columns.plan).toEqual({ column: "plan", sqlType: '"TeamPlan"', conversion: "plain" });
    expect(mapping.models.team!.columns.storageUsedBytes).toEqual({ column: "storageUsedBytes", sqlType: "int8", conversion: "bigint" });
    expect(mapping.models.team!.columns.createdAt).toEqual({ column: "createdAt", sqlType: "timestamptz", conversion: "timestamp" });
    expect(mapping.models.uploadLink!.columns.allowedMimeTypes).toEqual({ column: "allowedMimeTypes", sqlType: "text[]", conversion: "plain" });
    expect(mapping.models.uploadLinkSubscriber).toMatchObject({ key: ["linkId", "memberId"] });
    expect(mapping.models.uploadLinkSubscriber!.columns.id).toBeUndefined();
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
    expect(() => fromPrisma(datamodel, { syncAuthModels: ["Account"], omit: { TeamInvite: ["tokenHash"], Upload: ["uploadTokenHash", "ipHash"] }, notSecret: NOT_SECRET })).toThrow(/Account\.accessToken/);
  });

  it("keeps serverOnly models for rules, skips their secret check, and hides them from clients", () => {
    // TeamInvite's tokenHash needs no decision: the model never syncs.
    const schema = fromPrisma(datamodel, { serverOnly: ["TeamInvite"], omit: { Upload: ["uploadTokenHash", "ipHash"] }, notSecret: NOT_SECRET });
    expect(schema.meta.teamInvite.serverOnly).toBe(true);
    expect(schema.meta.team.serverOnly).toBe(false);
    expect("tokenHash" in schema.meta.teamInvite.fields).toBe(true);
    expectTypeOf<typeof schema.models.teamInvite.serverOnly>().toEqualTypeOf<true>();
    expectTypeOf<typeof schema.models.team.serverOnly>().toEqualTypeOf<false>();
    // @ts-expect-error "TeamInvite" is also serverOnly; pick one (and, excluded, it takes no omit)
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

  it("restricts the fields listed in `models.<Model>.restricted`, which also decides secret-looking names", () => {
    expect(sharekitSchema.meta.upload.restrictedFields).toEqual(["uploaderEmail"]);
    expectTypeOf<ClientRow<SharekitSchema, "upload">["uploaderEmail"]>().toEqualTypeOf<string | null | undefined>();
    expectTypeOf<ClientRow<SharekitSchema, "upload">["status"]>().toEqualTypeOf<"PENDING" | "COMPLETE" | "ABORTED">();
    const schema = fromPrisma(datamodel, { omit: SECRETS, notSecret: { Team: ["logoObjectKey"] }, models: { UploadFile: { restricted: ["objectKey"] } } });
    expect(schema.meta.uploadFile.restrictedFields).toEqual(["objectKey"]);
    expectTypeOf<ClientRow<typeof schema, "uploadFile">["objectKey"]>().toEqualTypeOf<string | undefined>();
    // @ts-expect-error teamId is the key of the relation "team"
    expect(() => fromPrisma(datamodel, { omit: SECRETS, notSecret: NOT_SECRET, models: { Upload: { restricted: ["teamId"] } } })).toThrow(
      'models.Upload.restricted: teamId is the key of the relation "team"; only plain fields can be restricted',
    );
    // @ts-expect-error Upload.ipHash is also omitted
    expect(() => fromPrisma(datamodel, { omit: SECRETS, notSecret: NOT_SECRET, models: { Upload: { restricted: ["ipHash"] } } })).toThrow("models.Upload.restricted: Upload.ipHash is also omitted");
    // @ts-expect-error UploadLinkSubscriber.linkId identifies the row
    expect(() => fromPrisma(datamodel, { omit: SECRETS, notSecret: NOT_SECRET, models: { UploadLinkSubscriber: { restricted: ["linkId"] } } })).toThrow("identifies the row");
    // @ts-expect-error fields of the named model only
    expect(() => fromPrisma(datamodel, { omit: SECRETS, notSecret: NOT_SECRET, models: { Upload: { restricted: ["nope"] } } })).toThrow('models.Upload.restricted: Upload has no field "nope"');
  });

  it("takes onDelete from schema.prisma: Cascade cascades, SetNull clears, anything else restricts", () => {
    const withAction = (action: string | null) => ({
      ...datamodel,
      models: datamodel.models.map((m) => (m.name !== "UploadFile" ? m : { ...m, fields: m.fields.map((f) => (f.name === "upload" ? { ...f, relationOnDelete: action } : f)) })),
    }) as unknown as typeof datamodel;
    const options = { omit: SECRETS, notSecret: NOT_SECRET } as const;
    expect(fromPrisma(withAction("Cascade"), options).meta.uploadFile.forward.upload).toMatchObject({ onDelete: "cascade" });
    for (const action of ["Restrict", "NoAction", "SetDefault"]) {
      const meta = fromPrisma(withAction(action), options).meta;
      expect(meta.uploadFile.forward.upload).toMatchObject({ onDelete: "restrict" });
      expect(meta.uploadFile.cascadingParents.map((relation) => relation.name)).not.toContain("upload");
    }
    // Prisma's defaults: Restrict when required, SetNull when optional.
    expect(fromPrisma(withAction(null), options).meta.uploadFile.forward.upload).toMatchObject({ onDelete: "restrict" });
    expect(fromPrisma(ledger).meta.entry.forward.book).toMatchObject({ onDelete: "restrict" });
    expect(sharekitSchema.meta.upload.forward.link).toMatchObject({ onDelete: "setNull", nullable: true });
  });

  it("refuses owned and onDelete in relation options, in types and at runtime", () => {
    // @ts-expect-error unknown option "owned" (relations take eager and mayBeUnreadable)
    expect(() => fromPrisma(datamodel, { omit: SECRETS, notSecret: NOT_SECRET, models: { UploadFile: { relations: { upload: { owned: true } } } } })).toThrow(
      'models.UploadFile.relations.upload: unknown option "owned" (relations take eager and mayBeUnreadable)',
    );
    // @ts-expect-error unknown option "onDelete": it comes from schema.prisma
    expect(() => fromPrisma(datamodel, { omit: SECRETS, notSecret: NOT_SECRET, models: { Upload: { relations: { link: { onDelete: "restrict" } } } } })).toThrow('unknown option "onDelete"');
    // @ts-expect-error unknown option "owned", even next to eager
    expect(() => fromPrisma(datamodel, { omit: SECRETS, notSecret: NOT_SECRET, models: { UploadFile: { relations: { upload: { eager: true, owned: true } } } } })).toThrow('unknown option "owned"');
  });

  it("rejects what cannot sync, with actionable errors", () => {
    // @ts-expect-error UploadLinkSubscriber.linkId is part of the primary key
    expect(() => fromPrisma(datamodel, { notSecret: NOT_SECRET, omit: { ...SECRETS, UploadLinkSubscriber: ["linkId"] } })).toThrow(/primary key/);
    const autoincrement = {
      models: [{ name: "Counter", dbName: null, primaryKey: null, fields: [{ ...datamodel.models[0]!.fields[0]!, type: "Int", default: { name: "autoincrement", args: [] }, hasDefaultValue: true }] }],
      enums: [],
    } as const;
    // @ts-expect-error Counter.id: only String ids sync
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
});

describe("fromPrisma models", () => {
  const base = { omit: SECRETS, notSecret: NOT_SECRET } as const;

  it("sets load modes; models not listed sync lazily", () => {
    expect(sharekitSchema.meta.team.load).toBe("eager");
    expect(sharekitSchema.meta.upload.load).toBe("eager");
    expect(sharekitSchema.meta.notification.load).toBe("lazy");
    expect(fromPrisma(datamodel, base).meta.team.load).toBe("lazy");
  });

  it("prefixes generated ids of String id columns", () => {
    const schema = fromPrisma(datamodel, { ...base, models: { User: { id: { prefix: "usr" } } } });
    expect(schema.meta.user.fields.id).toMatchObject({ kind: "id", prefix: "usr" });
    expect(schema.meta.user.fieldNames[0]).toBe("id");
    expect(schema.meta.team.fields.id).not.toHaveProperty("prefix");
    expectTypeOf<Row<typeof schema, "user">["id"]>().toEqualTypeOf<string>();
    expect(storageOf(schema)).toEqual(prismaMapping(datamodel, schema));
    expect(() => fromPrisma(datamodel, { ...base, models: { User: { id: { prefix: "u-1" } } } })).toThrow(/must be letters and digits/);
  });

  it("takes eager on relations that hold the foreign key", () => {
    expect(sharekitSchema.meta.uploadFile.forward.upload).toMatchObject({ onDelete: "cascade", eager: false });
    const schema = fromPrisma(datamodel, {
      ...base,
      models: {
        TeamMember: { relations: { user: { eager: true } } },
        Upload: { relations: { link: { eager: true } } },
        UploadFile: { relations: { upload: { eager: true } } },
      },
    });
    const meta = schema.meta;
    expect(meta.teamMember.forward.team).toMatchObject({ eager: false, onDelete: "cascade" });
    expect(meta.teamMember.forward.user).toMatchObject({ eager: true, onDelete: "cascade" });
    expect(meta.teamMember.cascadingParents.map((relation) => relation.name)).toEqual(["team", "user"]);
    expect(meta.upload.forward.link).toMatchObject({ eager: true, onDelete: "setNull", nullable: true });
    expect(meta.uploadFile.forward.upload).toMatchObject({ onDelete: "cascade", eager: true });
    expect(meta.team.inverse.members).toMatchObject({ source: "teamMember", fk: "teamId", onDelete: "cascade" });
  });

  it("takes mayBeUnreadable on required relations: the relation is marked, exported, and typed nullable on clients", () => {
    const schema = fromPrisma(datamodel, { ...base, models: { TeamMember: { relations: { team: { mayBeUnreadable: true }, user: { eager: true, mayBeUnreadable: true } } } } });
    expect(schema.meta.teamMember.forward.team).toMatchObject({ mayBeUnreadable: true, nullable: false, eager: false });
    expect(schema.meta.teamMember.forward.user).toMatchObject({ mayBeUnreadable: true, eager: true });
    expect(schema.meta.uploadFile.forward.upload?.mayBeUnreadable).not.toBe(true);
    expect(JSON.stringify(exportSchema(schema))).toContain('"mayBeUnreadable":true');
    type Member = EntitiesOf<typeof schema>["TeamMember"];
    expectTypeOf<Member["team"]>().toEqualTypeOf<EntitiesOf<typeof schema>["Team"] | null>();
  });

  it("refuses unknown and excluded models, in types and at runtime", () => {
    // @ts-expect-error "Nope" is not a Prisma model
    expect(() => fromPrisma(datamodel, { ...base, models: { Nope: { load: "eager" } } })).toThrow('models: "Nope" is not a Prisma model');
    // @ts-expect-error Session is excluded, so it takes no options
    expect(() => fromPrisma(datamodel, { ...base, models: { Session: { load: "eager" } } })).toThrow("models: Session doesn't sync (it's excluded), so it takes no options");
    // @ts-expect-error unknown option "lod"
    expect(() => fromPrisma(datamodel, { ...base, models: { Team: { lod: "eager" } } })).toThrow('models.Team: unknown option "lod"');
    // @ts-expect-error unknown option "load" at the top level: it moved into models
    expect(() => fromPrisma(datamodel, { ...base, load: { Team: "eager" } })).toThrow('fromPrisma: unknown option "load"');
    // @ts-expect-error restricted moved into models
    expect(() => fromPrisma(datamodel, { ...base, restricted: { Upload: ["uploaderEmail"] } })).toThrow('fromPrisma: unknown option "restricted"');
    // @ts-expect-error TeamInvite is serverOnly, so it never loads on clients
    expect(() => fromPrisma(datamodel, { ...base, serverOnly: ["TeamInvite"], models: { TeamInvite: { load: "eager" } } })).toThrow("TeamInvite is serverOnly");
  });

  it("takes unique keys schema.prisma can't declare in `models.<Model>.unique`, checked against the model's scalar fields", () => {
    const schema = fromPrisma(datamodel, { ...base, models: { Upload: { unique: [["linkId", "uploaderEmail"]] } } });
    expect(schema.meta.upload.uniqueKeys).toContainEqual(["linkId", "uploaderEmail"]);
    expectTypeOf<"linkId,uploaderEmail">().toMatchTypeOf<UniqueKeysOf<typeof schema, "upload">>();
    const satisfying = { ...base, models: { Upload: { unique: [["linkId", "uploaderEmail"]] } } } satisfies FromPrismaOptions<typeof datamodel>;
    expect(fromPrisma(datamodel, satisfying).meta.upload.uniqueKeys).toContainEqual(["linkId", "uploaderEmail"]);
    const listed = fromPrisma(datamodel, { sync: ["Team", "Upload"], omit: { Upload: SECRETS.Upload }, notSecret: { Team: NOT_SECRET.Team }, models: { Upload: { unique: [["linkId", "uploaderEmail"]] } } });
    expect(listed.meta.upload.uniqueKeys).toContainEqual(["linkId", "uploaderEmail"]);

    // @ts-expect-error Upload has no scalar field "linkKey"
    expect(() => fromPrisma(datamodel, { ...base, models: { Upload: { unique: [["linkId", "linkKey"]] } } })).toThrow('models.Upload.unique: Upload has no field "linkKey"');
    // @ts-expect-error Upload has no scalar field "team": a relation holds no column, its foreign key teamId does
    expect(() => fromPrisma(datamodel, { ...base, models: { Upload: { unique: [["team", "uploaderEmail"]] } } })).toThrow('models.Upload.unique: Upload has no field "team"');
    // @ts-expect-error unknown option "uniqe"
    expect(() => fromPrisma(datamodel, { ...base, models: { Upload: { uniqe: [["linkId"]] } } })).toThrow(
      'models.Upload: unknown option "uniqe" (models take load, id, restricted, archivable, relations and unique)',
    );
  });

  it("refuses misspelled model names in models, omit and notSecret, in types and at runtime", () => {
    // @ts-expect-error 'Uplaod' does not exist: did you mean 'Upload'?
    expect(() => fromPrisma(datamodel, { ...base, models: { Uplaod: { load: "eager" } } })).toThrow('models: "Uplaod" is not a Prisma model');
    // @ts-expect-error "Tema" is not a Prisma model, even next to a valid name
    expect(() => fromPrisma(datamodel, { ...base, models: { Upload: { load: "eager" }, Tema: { load: "eager" } } })).toThrow('models: "Tema" is not a Prisma model');
    // @ts-expect-error model names are case-sensitive: the Prisma name, not the client's camelCase key
    expect(() => fromPrisma(datamodel, { ...base, models: { uploadFile: { load: "eager" } } })).toThrow('models: "uploadFile" is not a Prisma model');
    // @ts-expect-error "Uplaod" is not a Prisma model
    expect(() => fromPrisma(datamodel, { notSecret: NOT_SECRET, omit: { ...SECRETS, Uplaod: ["ipHash"] } })).toThrow('omit: unknown model "Uplaod"');
    // @ts-expect-error "Tema" is not a Prisma model
    expect(() => fromPrisma(datamodel, { omit: SECRETS, notSecret: { ...NOT_SECRET, Tema: ["logoObjectKey"] } })).toThrow('notSecret: unknown model "Tema"');

    // Options written apart from the call are checked too.
    type Options = FromPrismaOptions<typeof datamodel>;
    // @ts-expect-error 'Tema' does not exist in models
    const annotated: Options = { models: { Tema: { load: "eager" } } };
    // @ts-expect-error 'Tema' does not exist in models
    const satisfying = { models: { Tema: { load: "eager" } } } satisfies Options;
    const valid = { ...base, models: { Team: { load: "eager" }, UploadFile: { relations: { upload: { eager: true } } } } } satisfies Options;
    expect(fromPrisma(datamodel, valid).meta.team.load).toBe("eager");
    void annotated;
    void satisfying;
  });

  it("refuses relations that don't hold a foreign key, in types and at runtime", () => {
    // @ts-expect-error User.teamMemberships doesn't hold the foreign key: set its options on TeamMember.user
    expect(() => fromPrisma(datamodel, { ...base, models: { User: { relations: { teamMemberships: { eager: true } } } } })).toThrow(
      "models.User.relations: User.teamMemberships doesn't hold the foreign key: set its options on TeamMember.user",
    );
    // @ts-expect-error the back side of a one-to-one relation
    expect(() => fromPrisma(datamodel, { ...base, models: { User: { relations: { notificationSettings: { eager: true } } } } })).toThrow("set its options on NotificationSettings.user");
    // @ts-expect-error Team has no relation "owner"
    expect(() => fromPrisma(datamodel, { ...base, models: { Team: { relations: { owner: { eager: true } } } } })).toThrow('Team has no relation "owner"');
    // @ts-expect-error a scalar field is not a relation
    expect(() => fromPrisma(datamodel, { ...base, models: { TeamMember: { relations: { teamId: { eager: true } } } } })).toThrow('TeamMember has no relation "teamId"');
    // @ts-expect-error TeamMember.user points at User, which is excluded
    expect(() => fromPrisma(datamodel, { ...base, exclude: ["User"], models: { TeamMember: { relations: { user: { eager: true } } } } })).toThrow("TeamMember.user points at User, which is excluded");
    // @ts-expect-error relations take eager and mayBeUnreadable
    expect(() => fromPrisma(datamodel, { ...base, models: { TeamMember: { relations: { team: { inverse: "people" } } } } })).toThrow('unknown option "inverse"');
  });

  it("refuses implicit many-to-many relations with guidance, unless a side is omitted", () => {
    const field = <const N extends string>(name: N, extra: Partial<Record<string, unknown>> = {}) => {
      return { name, kind: "scalar", type: "String", isList: false, isRequired: true, isId: false, isUnique: false, isUpdatedAt: false, hasDefaultValue: false, default: null, dbName: null, nativeType: null, relationName: null, relationFromFields: null, relationToFields: null, relationOnDelete: null, documentation: null, ...extra } as const;
    };
    const links = { ...field("teams"), kind: "object", type: "Team", isList: true, relationName: "ShareableLinkToTeam", relationFromFields: [], relationToFields: [] } as const;
    const teams = { ...field("shareableLinks"), kind: "object", type: "ShareableLink", isList: true, relationName: "ShareableLinkToTeam", relationFromFields: [], relationToFields: [] } as const;
    const manyToMany = {
      models: [
        { name: "Team", dbName: null, primaryKey: null, fields: [{ ...field("id"), isId: true }, field("name"), teams] },
        { name: "ShareableLink", dbName: null, primaryKey: null, fields: [{ ...field("id"), isId: true }, field("url"), links] },
      ],
      enums: [],
    } as const;
    // @ts-expect-error ShareableLink.teams ↔ Team.shareableLinks is an implicit many-to-many relation
    expect(() => fromPrisma(manyToMany)).toThrow(
      'fromPrisma: ShareableLink.teams ↔ Team.shareableLinks is an implicit many-to-many relation; its rows live in Prisma\'s join table _ShareableLinkToTeam, which has no model, so clientdb can\'t sync it. ' +
        "To sync it, make the join table an explicit model in schema.prisma (a ShareableLinkTeam model with shareableLinkId and teamId, their two relations, and @@id([shareableLinkId, teamId])). " +
        'To leave it out, omit the list fields: omit: { ShareableLink: ["teams"], Team: ["shareableLinks"] }.',
    );
    expect(Object.keys(fromPrisma(manyToMany, { omit: { ShareableLink: ["teams"], Team: ["shareableLinks"] } }).models).sort()).toEqual(["shareableLink", "team"]);
    expect(Object.keys(fromPrisma(manyToMany, { omit: { Team: ["shareableLinks"] } }).models)).toHaveLength(2);
    expect(Object.keys(fromPrisma(manyToMany, { exclude: ["ShareableLink"] }).models)).toEqual(["team"]);
    // Only implicit many-to-many relations can be omitted, not other relations.
    // @ts-expect-error back-relations aren't omittable
    expect(() => fromPrisma(datamodel, { omit: { Team: ["members"] } })).toThrow("omit: Team.members is a relation");
  });

  it("refuses an id prefix on ids that can't hold one, in types and at runtime", () => {
    // @ts-expect-error Team's id is @db.Uuid
    expect(() => fromPrisma(datamodel, { ...base, models: { Team: { id: { prefix: "team" } } } })).toThrow("models.Team.id: Team's id can't take a prefix");
    // @ts-expect-error a composite primary key has a derived id
    expect(() => fromPrisma(datamodel, { ...base, models: { UploadLinkSubscriber: { id: { prefix: "sub" } } } })).toThrow("UploadLinkSubscriber's id can't take a prefix");
    // @ts-expect-error the primary key is userId, not an id column
    expect(() => fromPrisma(datamodel, { ...base, models: { NotificationSettings: { id: { prefix: "ns" } } } })).toThrow("NotificationSettings's id can't take a prefix");
  });
});
