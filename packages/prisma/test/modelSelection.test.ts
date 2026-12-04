import { describe, expect, it } from "vitest";
import { fromPrisma } from "@clientdb/prisma";
import { scalar } from "./invoices";
import { prismaModels as datamodel } from "./sharekit/generated/clientdb";

const NOT_SECRET = { Team: ["logoObjectKey"], UploadFile: ["objectKey"] } as const;
const SECRETS = { TeamInvite: ["tokenHash"], Upload: ["uploadTokenHash", "ipHash"] } as const;

describe("choosing the models that sync", () => {
  it("syncs only the models in sync (and serverOnly ones), turning relations into others into plain keys", () => {
    const schema = fromPrisma(datamodel, { sync: ["User", "Team", "TeamMember"], serverOnly: ["TeamInvite"], omit: { TeamInvite: ["tokenHash"] }, notSecret: { Team: ["logoObjectKey"] } });
    expect(Object.keys(schema.meta).sort()).toEqual(["team", "teamInvite", "teamMember", "user"]);
    expect(schema.meta.teamInvite!.serverOnly).toBe(true);
    // Upload doesn't sync, so nothing points at it and nothing of it is typed.
    // @ts-expect-error upload isn't in the schema
    void schema.meta.upload;
  });

  it("syncs an auth model listed in sync, and one listed in syncAuthModels without sync", () => {
    const listed = fromPrisma(datamodel, { sync: ["User", "Session"], omit: { Session: ["token"] } });
    expect(Object.keys(listed.meta).sort()).toEqual(["session", "user"]);
    const optedIn = fromPrisma(datamodel, { syncAuthModels: ["Session"], omit: { ...SECRETS, Session: ["token"] }, notSecret: NOT_SECRET });
    expect(Object.keys(optedIn.meta)).toContain("session");
    expect(Object.keys(optedIn.meta)).not.toContain("account");
  });

  it("refuses configurations that mean nothing or contradict each other, in types and at startup", () => {
    // @ts-expect-error sync and exclude can't be combined
    expect(() => fromPrisma(datamodel, { sync: ["User"], exclude: ["Team"] })).toThrow("fromPrisma: pick sync or exclude: sync lists the models that sync, exclude the ones that don't");
    // @ts-expect-error with sync, auth models are listed in sync
    expect(() => fromPrisma(datamodel, { sync: ["User"], syncAuthModels: ["Session"] })).toThrow("fromPrisma: syncAuthModels can't be combined with sync: list the auth models in sync");
    // @ts-expect-error there is no include option
    expect(() => fromPrisma(datamodel, { include: ["User"] })).toThrow("fromPrisma: there is no \"include\" option. To sync only some models, list them in `sync`; to sync auth models such as Session, list them in `syncAuthModels`");
    // @ts-expect-error syncAuthModels takes auth models only
    expect(() => fromPrisma(datamodel, { syncAuthModels: ["Team"] })).toThrow("syncAuthModels: Team isn't an auth model");
    // @ts-expect-error list at least one model
    expect(() => fromPrisma(datamodel, { sync: [] })).toThrow("sync: list at least one model");
    // @ts-expect-error "Uplaod" is not a Prisma model
    expect(() => fromPrisma(datamodel, { sync: ["Uplaod"] })).toThrow('sync: unknown model "Uplaod"');
    // @ts-expect-error "TeamInvite" is also serverOnly; pick one
    expect(() => fromPrisma(datamodel, { sync: ["User", "TeamInvite"], serverOnly: ["TeamInvite"] })).toThrow('sync: "TeamInvite" is also serverOnly; pick one');
    // @ts-expect-error Upload doesn't sync, so it takes no options
    expect(() => fromPrisma(datamodel, { sync: ["User"], models: { Upload: { load: "eager" } } })).toThrow("models: Upload doesn't sync (it isn't in sync), so it takes no options");
    // @ts-expect-error Upload doesn't sync, so it takes no omit
    expect(() => fromPrisma(datamodel, { sync: ["User"], omit: { Upload: ["ipHash"] } })).toThrow("omit: Upload doesn't sync, so it takes no omit");
  });
});

describe("clientdb's own tables in schema.prisma", () => {
  // An earlier version's models, left in schema.prisma: integer ids, tables named clientdb_*.
  const legacy = {
    models: [
      { name: "User", dbName: null, primaryKey: null, fields: [{ ...scalar, name: "id", type: "String", isId: true }, { ...scalar, name: "name", type: "String" }] },
      { name: "ClientdbChange", dbName: "clientdb_changes", primaryKey: null, fields: [{ ...scalar, name: "id", type: "BigInt", isId: true }, { ...scalar, name: "model", type: "String" }] },
      { name: "ClientdbTransaction", dbName: null, primaryKey: null, fields: [{ ...scalar, name: "seq", type: "Int", isId: true }] },
      { name: "SyncCursor", dbName: "clientdb_cursors", primaryKey: null, fields: [{ ...scalar, name: "id", type: "Int", isId: true }] },
    ],
    enums: [],
  } as const;

  it("never syncs them, whatever their ids", () => {
    const schema = fromPrisma(legacy);
    expect(Object.keys(schema.meta)).toEqual(["user"]);
    expect(Object.keys(fromPrisma(legacy, { sync: ["User"] }).meta)).toEqual(["user"]);
  });

  it("refuses them in every option, in types and at startup", () => {
    // @ts-expect-error clientdb's tables aren't app models
    expect(() => fromPrisma(legacy, { exclude: ["ClientdbChange"] })).toThrow("exclude: ClientdbChange is clientdb's own table (or an earlier version's), never an app model; leave it out of the options");
    // @ts-expect-error clientdb's tables aren't app models
    expect(() => fromPrisma(legacy, { sync: ["User", "SyncCursor"] })).toThrow("sync: SyncCursor is clientdb's own table");
    // @ts-expect-error clientdb's tables aren't app models
    expect(() => fromPrisma(legacy, { models: { ClientdbTransaction: { load: "eager" } } })).toThrow("models: ClientdbTransaction is clientdb's own table");
  });
});
