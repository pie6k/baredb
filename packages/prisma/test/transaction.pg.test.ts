import { execFile } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import pg from "pg";
import { PrismaPg } from "@prisma/adapter-pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { generateId } from "@clientdb/schema";
import { connectClient, createEngine, createSession, defineMessages, TransactionRejected, type SyncEngine } from "@clientdb/server";
import { prismaTransaction } from "@clientdb/prisma";
import { PrismaClient } from "./sharekit/generated/prisma/client";
import { sharekitPermissions, sharekitSchema } from "./sharekit/sharekit";

const PG_URL = process.env.CLIENTDB_TEST_PG;
const describePg = PG_URL ? describe : describe.skip;
const SHAREKIT = fileURLToPath(new URL("./sharekit/", import.meta.url));
const PRISMA_CLI = createRequire(import.meta.url).resolve("prisma/build/index.js");

describePg("clients' changes in the app's Prisma transaction, with beforeCommit and afterCommit", () => {
  const name = `clientdb_tx_${Math.random().toString(36).slice(2, 10)}`;
  const url = (() => {
    const u = new URL(PG_URL ?? "postgres://x@localhost/x");
    u.pathname = `/${name}`;
    return u.toString();
  })();
  let prisma: InstanceType<typeof PrismaClient>;
  let pool: pg.Pool;
  let engine: SyncEngine<typeof sharekitSchema>;
  let team = "";
  const seen: { model: string; operation: string; before: unknown; after: unknown }[][] = [];
  const committed: { brandColor: string | null }[] = [];

  beforeAll(async () => {
    const admin = new pg.Client({ connectionString: PG_URL });
    await admin.connect();
    await admin.query(`CREATE DATABASE ${name}`);
    await admin.end();
    const ddl = await promisify(execFile)(process.execPath, [PRISMA_CLI, "migrate", "diff", "--from-empty", "--to-schema", "schema.prisma", "--script"], { cwd: SHAREKIT, env: { ...process.env, DATABASE_URL: url } });
    pool = new pg.Pool({ connectionString: url, max: 4 });
    await pool.query(ddl.stdout);
    prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: url }) });
    await prisma.user.create({ data: { id: "alice", name: "Alice", email: "alice@example.com" } });
    team = (await prisma.team.create({ data: { slug: "acme", name: "Acme" } })).id;
    await prisma.teamMember.create({ data: { teamId: team, userId: "alice", role: "OWNER" } });
    await prisma.uploadLink.create({ data: { teamId: team, slug: "inbox", title: "Inbox" } });

    engine = createEngine({
      schema: sharekitSchema,
      permissions: sharekitPermissions,
      database: pool,
      transaction: prismaTransaction(prisma, { timeoutMs: 20_000 }),
      // `@@unique([teamId, slug])` in schema.prisma, read by the generator.
      messages: defineMessages(sharekitSchema, { conflict: { uploadLink: { "teamId,slug": "Another link already uses this address." } } }),
      async beforeCommit(writes, $) {
        seen.push([...writes].map((write) => ({ model: write.model, operation: write.operation, before: write.before, after: write.after })));
        for (const { before, after } of writes.of("team")) {
          // Typed by model: a misspelled field doesn't compile.
          // @ts-expect-error `nmae` is not a field of team
          void after?.nmae;
          if (after?.name === "Refused") throw new TransactionRejected("Validation", "This name is taken by policy.");
          if (before?.name !== after?.name) {
            // The app's own server logic, with its own ORM, in the same transaction.
            await $.transaction.team.update({ where: { id: after!.id }, data: { brandColor: "#renamed" } });
            $.afterCommit(async () => {
              const row = await prisma.team.findUniqueOrThrow({ where: { id: after!.id } });
              committed.push({ brandColor: row.brandColor });
            });
          }
        }
      },
    });
    await engine.start();
  }, 60_000);

  afterAll(async () => {
    await engine?.stop();
    await prisma?.$disconnect();
    await pool?.end();
    const admin = new pg.Client({ connectionString: PG_URL });
    await admin.connect();
    await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
    await admin.end();
  });

  it("commits a client's writes and the hook's Prisma writes together, then runs afterCommit, and the client sees both", async () => {
    const alice = await connectClient(engine, { tenant: "default", viewer: "alice" });
    const link = generateId();
    await alice.db.$transaction(() => {
      alice.db.team.get(team)!.update({ name: "Acme Inc" });
      alice.db.uploadLink.create({ id: link, teamId: team, slug: "docs", title: "Docs" });
    }).confirmed;
    await engine.idle();
    // The hook saw every row the transaction wrote, before and after, typed by model.
    const writes = seen.at(-1)!;
    expect(writes.map((write) => `${write.operation} ${write.model}`).sort()).toEqual(["create uploadLink", "update team"]);
    expect(writes.find((write) => write.model === "team")).toMatchObject({ before: { name: "Acme" }, after: { name: "Acme Inc" } });
    expect(writes.find((write) => write.model === "uploadLink")).toMatchObject({ before: null, after: { slug: "docs", title: "Docs" } });
    // afterCommit ran after the commit: it read the hook's write as committed.
    expect(committed).toEqual([{ brandColor: "#renamed" }]);
    expect(alice.db.team.get(team)?.brandColor).toBe("#renamed");
    expect(alice.db.uploadLink.get(link)?.title).toBe("Docs");
    alice.disconnect();
  });

  it("rolls back the client's writes and the hook's when the hook throws, and skips afterCommit", async () => {
    const link = generateId();
    const result = await engine.mutate({ session: createSession("alice"), clientId: "c1" }, {
      clientId: "c1",
      clientTransactionId: generateId(),
      operations: [
        { type: "create", model: "uploadLink", id: link, data: { id: link, teamId: team, slug: "refused", title: "Refused" } },
        { type: "update", model: "team", id: team, data: { name: "Refused" } },
      ],
    });
    expect(result).toMatchObject({ ok: false, rejection: { code: "Validation", message: "This name is taken by policy." } });
    expect((await prisma.team.findUniqueOrThrow({ where: { id: team } })).name).toBe("Acme Inc");
    expect(await prisma.uploadLink.findUnique({ where: { id: link } })).toBeNull();
    expect(committed).toHaveLength(1);
  });

  it("words a duplicate the database refused through Prisma by its unique key", async () => {
    const link = generateId();
    const result = await engine.mutate({ session: createSession("alice"), clientId: "c1" }, {
      clientId: "c1",
      clientTransactionId: generateId(),
      operations: [{ type: "create", model: "uploadLink", id: link, data: { id: link, teamId: team, slug: "inbox", title: "Twice" } }],
    });
    expect(result).toEqual({ ok: false, rejection: { clientTransactionId: expect.any(String), code: "Conflict", message: "Another link already uses this address." } });
  });

  it("answers a resent transaction as a duplicate without applying it again", async () => {
    const link = generateId();
    const tx = { clientId: "c2", clientTransactionId: generateId(), operations: [{ type: "create" as const, model: "uploadLink", id: link, data: { id: link, teamId: team, slug: "once", title: "Once" } }] };
    expect(await engine.mutate({ session: createSession("alice"), clientId: "c2" }, tx)).toEqual({ ok: true });
    expect(await engine.mutate({ session: createSession("alice"), clientId: "c2" }, tx)).toEqual({ ok: true, duplicate: true });
    expect(await prisma.uploadLink.count({ where: { slug: "once" } })).toBe(1);
  });
});
