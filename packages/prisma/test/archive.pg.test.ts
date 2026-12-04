import { execFile } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import pg from "pg";
import { PrismaPg } from "@prisma/adapter-pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { fromPrisma } from "@clientdb/prisma";
import { connectClient, createEngine, defineModelRules, definePermissions, defineRule, type ConnectedClient, type SyncEngine } from "@clientdb/server";
import { PrismaClient } from "./sharekit/generated/prisma/client";
import { prismaModels } from "./sharekit/generated/clientdb";
import { invoices } from "./invoices";

const PG_URL = process.env.CLIENTDB_TEST_PG;
const describePg = PG_URL ? describe : describe.skip;
const run = promisify(execFile);
const SHAREKIT = fileURLToPath(new URL("./sharekit/", import.meta.url));
const PRISMA_CLI = createRequire(import.meta.url).resolve("prisma/build/index.js");
const HOUR = 3_600_000;

/** Teams archived in Prisma's own `archivedAt` / `archivedBy` columns. */
const teamsOnly = {
  exclude: ["TeamInvite", "UploadLink", "UploadLinkSubscriber", "Upload", "UploadFile", "NotificationSettings", "Notification", "OutboundEmail", "TeamSlugRedirect"],
  notSecret: { Team: ["logoObjectKey"] },
} as const;

const schema = fromPrisma(prismaModels, {
  ...teamsOnly,
  models: {
    User: { load: "eager" },
    Team: { load: "eager", archivable: true },
    TeamMember: { load: "eager" },
  },
});

const isMember = defineRule(schema, "team", (team, $) => {
  return team.members.some((member) => {
    return member.userId.is($.viewer.id);
  });
});

const permissions = definePermissions(schema, [
  defineModelRules(schema, "user", {
    read: (user, $) => {
      return user.id.is($.viewer.id);
    },
  }),
  defineModelRules(schema, "team", {
    read: (team) => {
      return isMember(team);
    },
    archive: {
      when: (team) => {
        return isMember(team);
      },
    },
  }),
  defineModelRules(schema, "teamMember", {
    read: (member, $) => {
      return $.canRead(member.team);
    },
  }),
]);

describePg("archivable models on Prisma-managed tables", () => {
  const name = `clientdb_ar_${Math.random().toString(36).slice(2, 10)}`;
  const url = (() => {
    const parsed = new URL(PG_URL ?? "postgres://x@localhost/x");
    parsed.pathname = `/${name}`;
    return parsed.toString();
  })();
  let prisma: InstanceType<typeof PrismaClient>;
  let pool: pg.Pool;
  let engine: SyncEngine<typeof schema>;
  const clients: ConnectedClient<typeof schema>[] = [];
  const ids = { alice: "user_alice", bob: "user_bob" } as const;

  const connect = async (viewer: string) => {
    const client = await connectClient(engine, { viewer });
    clients.push(client);
    return client;
  };
  const createTeam = async (slug: string) => {
    const team = await prisma.team.create({ data: { slug, name: slug } });
    for (const userId of Object.values(ids)) await prisma.teamMember.create({ data: { teamId: team.id, userId } });
    await engine.idle();
    return team.id;
  };

  beforeAll(async () => {
    const admin = new pg.Client({ connectionString: PG_URL });
    await admin.connect();
    await admin.query(`CREATE DATABASE ${name}`);
    await admin.end();
    const { stdout: ddl } = await run(process.execPath, [PRISMA_CLI, "migrate", "diff", "--from-empty", "--to-schema", "schema.prisma", "--script"], {
      cwd: SHAREKIT,
      env: { ...process.env, PRISMA_HIDE_UPDATE_MESSAGE: "1", SHAREKIT_DATABASE_URL: url },
    });
    pool = new pg.Pool({ connectionString: url, max: 8 });
    await pool.query(ddl);
    prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: url }) });
    for (const [key, id] of Object.entries(ids)) await prisma.user.create({ data: { id, name: key, email: `${key}@example.com` } });

    engine = createEngine({ permissions, database: pool, retention: { archived: "1h" } });
    await engine.setup();
    await engine.start();
  }, 60_000);

  afterAll(async () => {
    for (const client of clients) client.disconnect();
    await engine?.stop();
    await prisma?.$disconnect();
    await pool?.end();
    const admin = new pg.Client({ connectionString: PG_URL });
    await admin.connect();
    await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
    await admin.end();
  });

  it("archives and unarchives from a client into Prisma's columns, and hides the team on every member's device", async () => {
    const teamId = await createTeam("acme");
    const alice = await connect(ids.alice);
    const bob = await connect(ids.bob);
    expect(bob.db.team.get(teamId)?.isArchived).toBe(false);

    await alice.db.team.get(teamId)!.archive().confirmed;
    const archived = await prisma.team.findUniqueOrThrow({ where: { id: teamId } });
    expect(archived.archivedAt).toBeInstanceOf(Date);
    expect(archived.archivedBy).toBe(ids.alice);
    await engine.idle();
    await waitFor(() => bob.db.team.get(teamId)?.isArchived === true);
    expect(bob.db.team.all.map((team) => team.id)).not.toContain(teamId);
    expect(bob.db.team.archived.all.map((team) => team.id)).toContain(teamId);

    await bob.db.team.get(teamId)!.unarchive().confirmed;
    expect((await prisma.team.findUniqueOrThrow({ where: { id: teamId } })).archivedAt).toBeNull();
    await engine.idle();
    await waitFor(() => alice.db.team.get(teamId)?.isArchived === false);
  });

  it("syncs an archive written by Prisma Client", async () => {
    const teamId = await createTeam("globex");
    const alice = await connect(ids.alice);
    await prisma.team.update({ where: { id: teamId }, data: { archivedAt: new Date(), archivedBy: ids.bob } });
    await engine.idle();
    await waitFor(() => alice.db.team.get(teamId)?.isArchived === true);
    expect(alice.db.team.get(teamId)?.archivedBy).toBe(ids.bob);
  });

  it("prune() deletes teams archived longer than retention.archived, with their members, and the deletes sync", async () => {
    const old = await createTeam("initech");
    const recent = await createTeam("hooli");
    await prisma.team.update({ where: { id: old }, data: { archivedAt: new Date(Date.now() - 2 * HOUR), archivedBy: ids.alice } });
    await prisma.team.update({ where: { id: recent }, data: { archivedAt: new Date(Date.now() - HOUR / 2), archivedBy: ids.alice } });
    await engine.idle();
    const alice = await connect(ids.alice);
    expect(alice.db.team.get(old)).toBeTruthy();

    const result = await engine.prune();
    expect(result.archived).toEqual({ team: 1 });
    expect(await prisma.team.findUnique({ where: { id: old } })).toBeNull();
    expect(await prisma.teamMember.count({ where: { teamId: old } })).toBe(0);
    expect(await prisma.team.findUnique({ where: { id: recent } })).not.toBeNull();
    await engine.idle();
    await waitFor(() => alice.db.team.get(old) === undefined);
    expect(alice.db.teamMember.all.filter((member) => member.teamId === old)).toEqual([]);
    expect((await engine.prune()).archived).toEqual({});
  });
});

describe("archivable models in fromPrisma", () => {
  it("needs nullable archivedAt and archivedBy columns, in types and at runtime", () => {
    expect(schema.meta.team.archivable).toBe(true);
    expect(schema.meta.team.fields.archivedBy?.kind).toBe("uuid");
    expect(fromPrisma(prismaModels, teamsOnly).meta.team.archivable).toBe(false);
    // @ts-expect-error User can't be archivable without the columns archivedAt DateTime? and archivedBy String?
    expect(() => fromPrisma(prismaModels, { ...teamsOnly, models: { User: { archivable: true } } })).toThrow(
      "models.User.archivable: User can't be archivable without the columns archivedAt DateTime? and archivedBy String?: add them to schema.prisma",
    );
    // @ts-expect-error Invoice can't be archivable without the column archivedBy String?
    expect(() => fromPrisma(withArchivedAt, { models: { Invoice: { archivable: true } } })).toThrow(
      "models.Invoice.archivable: Invoice can't be archivable without the column archivedBy String?: add it to schema.prisma",
    );
    // @ts-expect-error Team.archivedBy is omitted, but every reader needs it to hide archived rows
    expect(() => fromPrisma(prismaModels, { ...teamsOnly, omit: { Team: ["archivedBy"] }, models: { Team: { archivable: true } } })).toThrow(
      "models.Team.archivable: Team.archivedBy is omitted",
    );
  });
});

const invoice = invoices.models[0];
const withArchivedAt = {
  ...invoices,
  models: [{ ...invoice, fields: [...invoice.fields, { ...invoice.fields[1], name: "archivedAt", type: "DateTime", isRequired: false, hasDefaultValue: false, default: null }] }],
} as const;

async function waitFor(check: () => boolean, timeout = 5000) {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > timeout) throw new Error("condition not met in time");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}
