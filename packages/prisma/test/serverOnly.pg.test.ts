import { execFile } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import pg from "pg";
import { PrismaPg } from "@prisma/adapter-pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { fromPrisma, schemaTriggersSql } from "@clientdb/prisma";
import { connectClient, createEngine, defineModelRules, definePermissions, type ConnectedClient, type SyncEngine } from "@clientdb/server";
import { PrismaClient } from "./sharekit/generated/prisma/client";
import { prismaModels } from "./sharekit/generated/clientdb";

const PG_URL = process.env.CLIENTDB_TEST_PG;
const describePg = PG_URL ? describe : describe.skip;
const run = promisify(execFile);
const SHAREKIT = fileURLToPath(new URL("./sharekit/", import.meta.url));
const PRISMA_CLI = createRequire(import.meta.url).resolve("prisma/build/index.js");

/** Teams whose membership table never reaches clients: rules read it to decide who sees which team. */
const schema = fromPrisma(prismaModels, {
  exclude: ["TeamInvite", "UploadLink", "UploadLinkSubscriber", "Upload", "UploadFile", "NotificationSettings", "Notification", "OutboundEmail", "TeamSlugRedirect"],
  serverOnly: ["TeamMember"],
  notSecret: { Team: ["logoObjectKey"] },
  models: { User: { load: "eager" }, Team: { load: "eager" } },
});

const permissions = definePermissions(schema, [
  defineModelRules(schema, "user", {
    read: (user, $) => {
      return user.id.is($.viewer.id);
    },
  }),
  defineModelRules(schema, "team", {
    read: (team, $) => {
      return team.members.some((member) => {
        return member.userId.is($.viewer.id);
      });
    },
  }),
]);

describePg("a serverOnly membership model written through Prisma", () => {
  const name = `clientdb_so_${Math.random().toString(36).slice(2, 10)}`;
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
  let acme = "";
  let globex = "";
  let aliceInAcme = "";

  const connect = async (viewer: string) => {
    const client = await connectClient(engine, { viewer });
    clients.push(client);
    return client;
  };
  const teamNames = (client: ConnectedClient<typeof schema>) => {
    return client.db.team.all.map((team) => team.name).sort();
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
    acme = (await prisma.team.create({ data: { slug: "acme", name: "Acme" } })).id;
    globex = (await prisma.team.create({ data: { slug: "globex", name: "Globex" } })).id;
    // Written before clientdb was added: migrate() adopts it, so its later delete still re-routes.
    aliceInAcme = (await prisma.teamMember.create({ data: { teamId: acme, userId: ids.alice } })).id;

    engine = createEngine({ permissions, database: pool });
    await engine.migrate();
    await pool.query(schemaTriggersSql(schema));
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

  it("captures the membership table and keeps its rows out of the sync log", async () => {
    expect(await engine.captureDrift()).toEqual({ missing: [], unmapped: [] });
    expect(await engine.untracked()).toEqual([]);
    const alice = await connect(ids.alice);
    const bob = await connect(ids.bob);
    expect(teamNames(alice)).toEqual(["Acme"]);
    expect(teamNames(bob)).toEqual([]);
    expect("teamMember" in alice.db).toBe(false);

    const logged = await pool.query(`SELECT count(*)::int AS n FROM clientdb_log, jsonb_array_elements(actions) action WHERE action->>'model' = 'teamMember'`);
    expect(logged.rows[0].n).toBe(0);
  });

  it("re-routes teams when Prisma Client creates, moves and deletes memberships", async () => {
    const alice = await connect(ids.alice);
    const bob = await connect(ids.bob);

    const bobMembership = (await prisma.teamMember.create({ data: { teamId: acme, userId: ids.bob } })).id;
    await engine.idle();
    await waitFor(() => teamNames(bob).join() === "Acme");

    await prisma.teamMember.update({ where: { id: bobMembership }, data: { teamId: globex } });
    await engine.idle();
    await waitFor(() => teamNames(bob).join() === "Globex");
    expect(teamNames(alice)).toEqual(["Acme"]);

    await prisma.teamMember.delete({ where: { id: aliceInAcme } });
    await engine.idle();
    await waitFor(() => teamNames(alice).length === 0);
    expect(teamNames(bob)).toEqual(["Globex"]);

    await pool.query(`DELETE FROM "TeamMember" WHERE id = $1`, [bobMembership]);
    await engine.idle();
    await waitFor(() => teamNames(bob).length === 0);

    const logged = await pool.query(`SELECT count(*)::int AS n FROM clientdb_log, jsonb_array_elements(actions) action WHERE action->>'model' = 'teamMember'`);
    expect(logged.rows[0].n).toBe(0);
  });

  it("re-routes the same way for system writes, which may write serverOnly models (clients may not)", async () => {
    const alice = await connect(ids.alice);
    const membership = "0193a000-0000-7000-8000-000000000001";
    await engine.systemWrite([{ type: "create", model: "teamMember", id: membership, data: { teamId: globex, userId: ids.alice, role: "MEMBER" } }]);
    await engine.idle();
    await waitFor(() => teamNames(alice).join() === "Globex");

    await engine.systemWrite([{ type: "delete", model: "teamMember", id: membership }]);
    await engine.idle();
    await waitFor(() => teamNames(alice).length === 0);
  });
});

async function waitFor(check: () => boolean, timeout = 5000) {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > timeout) throw new Error("condition not met in time");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}
