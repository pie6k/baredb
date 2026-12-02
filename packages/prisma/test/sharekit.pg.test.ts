import { execFile } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import pg from "pg";
import { PrismaPg } from "@prisma/adapter-pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readFile } from "node:fs/promises";
import { prismaExecutor } from "@clientdb/prisma";
import { clientdbHandler, connectClient, createEngine, type ConnectedClient, type SyncEngine } from "@clientdb/server";
import { PrismaClient } from "./sharekit/generated/prisma/client";
import { sharekitPermissions, sharekitSchema, type SharekitSchema } from "./sharekit/sharekit";

const PG_URL = process.env.CLIENTDB_TEST_PG;
const describePg = PG_URL ? describe : describe.skip;
const run = promisify(execFile);
const SHAREKIT = fileURLToPath(new URL("./sharekit/", import.meta.url));
const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const PRISMA_CLI = createRequire(import.meta.url).resolve("prisma/build/index.js");

async function prismaCli(args: string[], url: string): Promise<{ code: number; stdout: string }> {
  try {
    const { stdout } = await run(process.execPath, [PRISMA_CLI, ...args], { cwd: SHAREKIT, env: { ...process.env, PRISMA_HIDE_UPDATE_MESSAGE: "1", SHAREKIT_DATABASE_URL: url } });
    return { code: 0, stdout };
  } catch (error) {
    const e = error as { code?: number; stdout?: string; stderr?: string };
    if (typeof e.code === "number") return { code: e.code, stdout: `${e.stdout}${e.stderr}` };
    throw error;
  }
}

type Client = ConnectedClient<SharekitSchema>;
const GiB = 2 ** 30;

describePg("ShareKit on Prisma-managed tables", () => {
  const name = `clientdb_sk_${Math.random().toString(36).slice(2, 10)}`;
  const url = (() => {
    const u = new URL(PG_URL ?? "postgres://x@localhost/x");
    u.pathname = `/${name}`;
    return u.toString();
  })();
  let prisma: InstanceType<typeof PrismaClient>;
  let pool: pg.Pool;
  let engine: SyncEngine;
  const clients: Client[] = [];
  let alice: Client, bob: Client, carol: Client;
  const ids = { alice: "user_alice", bob: "user_bob", carol: "user_carol" } as const;
  let team1: string, team2: string, bobMember: string, aliceMember: string, link: string, upload: string, invite: string;

  const connect = async (viewerId: string) => {
    const client = await connectClient(engine, { schema: sharekitSchema, tenant: "default", viewer: viewerId });
    clients.push(client);
    return client;
  };
  /** An app write the way ShareKit's tRPC routers do it: plain Prisma Client, no clientdb call (the triggers capture it). */
  const appWrite = async (write: (tx: Parameters<Parameters<typeof prisma.$transaction>[0]>[0]) => Promise<unknown>) => {
    await prisma.$transaction(async (tx) => {
      await write(tx);
    });
    await engine.idle();
  };

  beforeAll(async () => {
    const admin = new pg.Client({ connectionString: PG_URL });
    await admin.connect();
    await admin.query(`CREATE DATABASE ${name}`);
    await admin.end();
    // The database is created by Prisma's own migration SQL, engine tables included.
    const ddl = await prismaCli(["migrate", "diff", "--from-empty", "--to-schema", "schema.prisma", "--script"], url);
    expect(ddl.code).toBe(0);
    pool = new pg.Pool({ connectionString: url, max: 8 });
    await pool.query(ddl.stdout);
    prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: url }) });

    // Data that exists before clientdb is added to the app.
    for (const [key, id] of Object.entries(ids)) await prisma.user.create({ data: { id, name: key, email: `${key}@example.com` } });
    team1 = (await prisma.team.create({ data: { slug: "acme", name: "Acme" } })).id;
    team2 = (await prisma.team.create({ data: { slug: "globex", name: "Globex" } })).id;
    aliceMember = (await prisma.teamMember.create({ data: { teamId: team1, userId: ids.alice, role: "OWNER" } })).id;
    bobMember = (await prisma.teamMember.create({ data: { teamId: team1, userId: ids.bob } })).id;
    await prisma.teamMember.create({ data: { teamId: team2, userId: ids.carol, role: "OWNER" } });
    await prisma.teamSlugRedirect.create({ data: { slug: "acme-old", teamId: team1 } });
    invite = (await prisma.teamInvite.create({ data: { teamId: team1, email: "dan@example.com", tokenHash: "secret-hash", expiresAt: new Date(Date.now() + 86_400_000), invitedByUserId: ids.alice } })).id;
    link = (await prisma.uploadLink.create({ data: { teamId: team1, slug: "inbox", title: "Inbox", allowedMimeTypes: ["application/pdf"], maxFileSizeBytes: BigInt(6 * GiB), createdByUserId: ids.alice } })).id;
    upload = (
      await prisma.upload.create({
        data: {
          teamId: team1,
          linkId: link,
          uploaderEmail: "client@example.com",
          status: "COMPLETE",
          totalBytes: BigInt(5.5 * GiB),
          fileCount: 1,
          uploadTokenHash: "upload-secret",
          ipHash: "ip-secret",
          files: { create: [{ teamId: team1, objectKey: "k/1", filename: "big.mov", mimeType: "video/quicktime", sizeBytes: BigInt(5.5 * GiB), status: "COMPLETE" }] },
        },
      })
    ).id;
    await prisma.upload.create({ data: { teamId: team2, uploadTokenHash: "other", status: "PENDING" } });
    await prisma.notificationSettings.create({ data: { userId: ids.alice } });

    // The mapping onto Prisma's tables comes with the schema (fromPrisma).
    engine = createEngine({ schema: sharekitSchema, permissions: sharekitPermissions, database: pool });
    await engine.migrate();
    await engine.start();
  }, 60_000);

  afterAll(async () => {
    for (const c of clients) c.disconnect();
    await engine?.stop();
    await prisma?.$disconnect();
    await pool?.end();
    const admin = new pg.Client({ connectionString: PG_URL });
    await admin.connect();
    await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
    await admin.end();
  });

  it("adopts existing rows and syncs them with permissions, native types and without omitted secrets", async () => {
    alice = await connect(ids.alice);
    carol = await connect(ids.carol);
    expect(alice.db.team.all.map((t) => t.name)).toEqual(["Acme"]);
    expect(alice.db.user.all.map((u) => u.name).sort()).toEqual(["alice", "bob"]);
    expect(carol.db.team.all.map((t) => t.name)).toEqual(["Globex"]);
    expect(carol.db.upload.all.map((u) => u.status)).toEqual(["PENDING"]);

    const l = alice.db.uploadLink.get(link)!;
    expect(l.allowedMimeTypes).toEqual(["application/pdf"]);
    expect(l.maxFileSizeBytes).toBe(6 * GiB);
    expect(typeof l.createdAt).toBe("number");
    const u = alice.db.upload.get(upload)!;
    expect(u.totalBytes).toBe(5.5 * GiB);
    expect(u.files.all.map((f) => f.sizeBytes)).toEqual([5.5 * GiB]);
    expect("uploadTokenHash" in u && u.uploadTokenHash).toBeFalsy();
    const inv = alice.db.teamInvite.get(invite)!;
    expect(inv.email).toBe("dan@example.com");
    expect((inv as unknown as Record<string, unknown>).tokenHash).toBeUndefined();
    expect(alice.db.notificationSettings.get(ids.alice)!.submissionEmailCadence).toBe("IMMEDIATE");
    expect(alice.db.teamSlugRedirect.get("acme-old")!.teamId).toBe(team1);

    bob = await connect(ids.bob);
    expect(bob.db.teamInvite.all).toEqual([]);
    expect(bob.db.notificationSettings.all).toEqual([]);
    expect(bob.db.upload.all.map((x) => x.id)).toEqual([upload]);
    // uploaderEmail is restricted to team admins: members get the upload without it.
    expect(u.uploaderEmail).toBe("client@example.com");
    expect(bob.db.upload.get(upload)!.uploaderEmail).toBeUndefined();
  });

  it("writes client transactions into Prisma's tables", async () => {
    const before = (await prisma.team.findUniqueOrThrow({ where: { id: team1 } })).updatedAt.getTime();
    await alice.db.team.get(team1)!.update({ name: "Acme Inc" }).confirmed;
    const team = await prisma.team.findUniqueOrThrow({ where: { id: team1 } });
    expect(team.name).toBe("Acme Inc");
    expect(team.updatedAt.getTime()).toBeGreaterThan(before);
    // teamInvite omits tokenHash, which is required without a default: creating one is refused clearly, not with a database error.
    const invite = alice.db.$transaction(() => void alice.db.teamInvite.create({ teamId: team1, email: "eve@example.com", expiresAt: Date.now() + 60_000 }));
    await expect(invite.confirmed).rejects.toThrow(/teamInvite rows can't be created through clientdb: tokenHash is omitted/);
    // The client stamped @updatedAt at once and the table keeps that value; other devices receive it.
    expect(team.updatedAt.getTime()).toBe(alice.db.team.get(team1)!.updatedAt);
    await vi_waitFor(() => bob.db.team.get(team1)?.updatedAt === team.updatedAt.getTime());

    const created = alice.db.uploadLink.create({ teamId: team1, slug: "big", title: "Big files", allowedMimeTypes: ["video/mp4"], maxFileSizeBytes: 5 * GiB });
    await engine.idle();
    const row = await prisma.uploadLink.findUniqueOrThrow({ where: { id: created.id } });
    expect(row).toMatchObject({ slug: "big", allowedMimeTypes: ["video/mp4"], maxFileSizeBytes: BigInt(5 * GiB), requireEmail: false, createdByUserId: null });
    expect(row.createdAt).toBeInstanceOf(Date);
    await vi_waitFor(() => bob.db.uploadLink.get(created.id)?.title === "Big files");

    // Composite primary key: the id is derived from the key fields on both sides.
    const sub = alice.db.uploadLinkSubscriber.create({ linkId: link, memberId: aliceMember });
    expect(sub.id).toBe(`${link}|${aliceMember}`);
    await engine.idle();
    expect(await prisma.uploadLinkSubscriber.findUnique({ where: { linkId_memberId: { linkId: link, memberId: aliceMember } } })).not.toBeNull();
    await vi_waitFor(() => bob.db.uploadLinkSubscriber.get(sub.id) !== undefined);
    await alice.db.notificationSettings.get(ids.alice)!.update({ submissionEmailCadence: "OFF" }).confirmed;
    expect((await prisma.notificationSettings.findUniqueOrThrow({ where: { userId: ids.alice } })).submissionEmailCadence).toBe("OFF");

    // Permission rules still apply: members cannot change roles.
    const denied = bob.db.teamMember.get(bobMember)!.update({ role: "OWNER" });
    await expect(denied.confirmed).rejects.toThrow(/Not allowed|Forbidden/);
    expect((await prisma.teamMember.findUniqueOrThrow({ where: { id: bobMember } })).role).toBe("MEMBER");
  });

  it("adopts rows written outside clientdb after migrate (seeds, admin tools) and warns about them in development", async () => {
    const seededLink = async (slug: string) =>
      (await prisma.uploadLink.create({ data: { teamId: team1, slug, title: slug, allowedMimeTypes: [], maxFileSizeBytes: BigInt(1), createdByUserId: ids.alice } })).id;
    // Before the capture triggers are installed, a seed script's Prisma writes don't sync.
    const first = await seededLink("seeded-1");
    const second = await seededLink("seeded-2");
    expect(await engine.untracked()).toEqual([{ model: "uploadLink", rows: 2 }]);
    expect(await engine.migrationPlan()).toMatchObject({ pending: [], changes: [], rerouted: [], untracked: { uploadLink: 2 }, refusal: null });
    const fresh = await connect(ids.alice);
    expect(fresh.db.uploadLink.get(first)).toBeUndefined();

    // The Next.js handler warns once, on its first request.
    const route = clientdbHandler(engine, { session: () => ({ viewer: ids.alice }), warnUntracked: true });
    const warnings: string[] = [];
    const warn = console.warn;
    console.warn = (message: unknown) => void warnings.push(String(message));
    try {
      for (let i = 0; i < 2; i++) await (await route.GET(new Request("http://app.test/api/sync/bootstrap"))).text();
    } finally {
      console.warn = warn;
    }
    expect(warnings).toEqual([
      expect.stringContaining("clientdb: 2 uploadLink rows are not tracked (written outside clientdb"),
      expect.stringMatching(/writes to user, team, .* won't reach clients: their tables have no clientdb capture triggers.*npx clientdb-prisma triggers/),
    ]);
    expect(warnings[0]).toContain("engine.migrate()");

    // engine.resync() without a model resyncs every synced model, adopting untracked rows on the way.
    const resynced = await engine.resync();
    expect(resynced.mode).toBe("rows");
    expect(resynced.rows).toBeGreaterThan(2);
    await engine.idle();
    await vi_waitFor(() => !!alice.db.uploadLink.get(first) && !!alice.db.uploadLink.get(second));
    expect(await engine.untracked()).toEqual([]);

    // Re-running migrate() adopts whatever was written since, not only on the first run.
    const third = await seededLink("seeded-3");
    const upload3 = (await prisma.upload.create({ data: { teamId: team1, linkId: third, uploadTokenHash: "seed", status: "PENDING" } })).id;
    const migrated = await engine.migrate();
    expect(migrated.reconciled).toEqual({ uploadLink: 1, upload: 1 });
    expect(migrated.rerouted).toEqual([]);
    await engine.idle();
    await vi_waitFor(() => alice.db.uploadLink.get(third)?.title === "seeded-3" && alice.db.upload.get(upload3)?.linkId === third);
    expect(carol.db.uploadLink.get(third)).toBeUndefined();
    expect(await engine.untracked()).toEqual([]);
  });

  it("syncs plain Prisma Client writes once the capture triggers are installed (nested writes, cascades, SET NULL)", async () => {
    // The generator's triggers.sql covers every app table, excluded ones too.
    await pool.query(await readFile(new URL("./sharekit/generated/clientdb/triggers.sql", import.meta.url), "utf8"));
    expect(await engine.uncaptured()).toEqual([]);
    expect((await engine.migrationPlan()).triggers).toEqual({ missing: [], unmapped: ["Account", "OutboundEmail", "Session", "Verification"] });
    // The app adds the output of `npx clientdb-prisma triggers <module>` as a migration: the schema's models only.
    const { stdout: synced } = await run(process.execPath, ["packages/prisma/bin/clientdb-prisma.mjs", "triggers", "packages/prisma/test/sharekit/sharekit.ts"], { cwd: ROOT });
    expect(synced).toContain(`CREATE TRIGGER clientdb_capture_insert AFTER INSERT ON "User"`);
    expect(synced).not.toContain(`ON "Session"`);
    await pool.query(synced);
    expect((await engine.migrationPlan()).triggers).toEqual({ missing: [], unmapped: [] });

    let fresh = "";
    await appWrite(async (tx) => {
      const u = await tx.upload.create({
        data: { teamId: team1, linkId: link, uploadTokenHash: "t2", files: { create: [{ teamId: team1, objectKey: "k/2", filename: "a.pdf", mimeType: "application/pdf", sizeBytes: 10n }] } },
      });
      fresh = u.id;
    });
    await vi_waitFor(() => alice.db.upload.get(fresh)?.files.all.length === 1 && bob.db.upload.get(fresh) !== undefined);

    // Promotion through Prisma, also passed to engine.changed() in the same transaction: logged once.
    await prisma.$transaction(async (tx) => {
      await tx.teamMember.update({ where: { id: bobMember }, data: { role: "ADMIN" } });
      await engine.changed({ teamMember: [bobMember] }, { transaction: prismaExecutor(tx) });
    });
    await engine.idle();
    const promotions = await pool.query(`SELECT count(*)::int AS n FROM clientdb_log, jsonb_array_elements(actions) a WHERE a->>'model' = 'teamMember' AND a->>'id' = $1 AND a->'data'->>'role' = 'ADMIN'`, [bobMember]);
    expect(promotions.rows[0].n).toBe(1);
    await vi_waitFor(() => bob.db.teamInvite.get(invite) !== undefined);

    // Deleting a link: Postgres sets Upload.linkId to NULL (onDelete: SetNull) and cascades subscribers.
    await appWrite(async (tx) => {
      await tx.uploadLink.delete({ where: { id: link } });
    });
    await vi_waitFor(() => alice.db.uploadLink.get(link) === undefined && alice.db.upload.get(upload)?.linkId === null && alice.db.uploadLinkSubscriber.all.length === 0);

    // Deleting an upload: Postgres cascades its files; clients drop both.
    const fileIds = alice.db.upload.get(fresh)!.files.all.map((f) => f.id);
    await appWrite(async (tx) => {
      await tx.upload.delete({ where: { id: fresh } });
    });
    await vi_waitFor(() => alice.db.upload.get(fresh) === undefined && fileIds.every((id) => alice.db.uploadFile.get(id) === undefined));

    // Removing bob from the team revokes everything team-scoped.
    await appWrite(async (tx) => {
      await tx.teamMember.delete({ where: { id: bobMember } });
    });
    await vi_waitFor(() => bob.db.team.all.length === 0 && bob.db.upload.all.length === 0 && bob.db.uploadFile.all.length === 0);
    expect(bob.db.user.all.map((u) => u.id)).toEqual([ids.bob]);
    expect(alice.db.user.all.map((u) => u.id)).toEqual([ids.alice]);
  });

  it("masks restricted fields of Prisma Client writes, and reveals them when a member becomes an admin", async () => {
    let membership = "";
    await appWrite(async (tx) => {
      membership = (await tx.teamMember.create({ data: { teamId: team1, userId: ids.bob } })).id;
    });
    await vi_waitFor(() => bob.db.upload.get(upload) !== undefined);
    await appWrite((tx) => tx.upload.update({ where: { id: upload }, data: { uploaderEmail: "new@example.com" } }));
    await vi_waitFor(() => alice.db.upload.get(upload)?.uploaderEmail === "new@example.com");
    expect(bob.db.upload.get(upload)!.uploaderEmail).toBeUndefined();
    // Row groups say who reads the row; field_readers who reads its restricted fields.
    const stored = await pool.query(`SELECT groups, field_readers FROM clientdb_row WHERE model = 'upload' AND id = $1`, [upload]);
    expect(stored.rows[0].groups).toEqual([`team.member|${team1}`]);
    expect(stored.rows[0].field_readers).toEqual({ [`team.admin|${team1}`]: ["uploaderEmail"] });
    await appWrite((tx) => tx.teamMember.update({ where: { id: membership }, data: { role: "ADMIN" } }));
    await vi_waitFor(() => bob.db.upload.get(upload)?.uploaderEmail === "new@example.com");
    await appWrite((tx) => tx.teamMember.update({ where: { id: membership }, data: { role: "MEMBER" } }));
    await vi_waitFor(() => bob.db.upload.get(upload) !== undefined && bob.db.upload.get(upload)!.uploaderEmail === undefined);
  });

  it("captures raw SQL too, and engine.reconcile() repairs writes the triggers never saw", async () => {
    await pool.query(`UPDATE "Team" SET name = 'Acme (raw SQL)' WHERE id = $1`, [team1]);
    await engine.idle();
    await vi_waitFor(() => alice.db.team.get(team1)?.name === "Acme (raw SQL)");

    // Triggers disabled (e.g. a restore or a bulk load with session_replication_role = replica).
    await pool.query(`ALTER TABLE "Team" DISABLE TRIGGER USER`);
    try {
      await pool.query(`UPDATE "Team" SET name = 'Acme (unseen)' WHERE id = $1`, [team1]);
    } finally {
      await pool.query(`ALTER TABLE "Team" ENABLE TRIGGER USER`);
    }
    await pool.query(`ALTER TABLE "TeamSlugRedirect" DISABLE TRIGGER USER`);
    await pool.query(`INSERT INTO "TeamSlugRedirect" (slug, "teamId") VALUES ('acme-new', $1)`, [team1]);
    await pool.query(`DELETE FROM "TeamSlugRedirect" WHERE slug = 'acme-old'`);
    await pool.query(`ALTER TABLE "TeamSlugRedirect" ENABLE TRIGGER USER`);
    await engine.idle();
    expect(alice.db.team.get(team1)?.name).toBe("Acme (raw SQL)");

    expect(await engine.reconcile()).toEqual({ team: 1, teamSlugRedirect: 2 });
    await engine.idle();
    await vi_waitFor(() => alice.db.team.get(team1)?.name === "Acme (unseen)" && !alice.db.teamSlugRedirect.get("acme-old") && !!alice.db.teamSlugRedirect.get("acme-new"));
    expect(await engine.reconcile()).toEqual({});
  });

  it("answers a first bootstrap from current data on an HTTP-only server without a background sequencer", async () => {
    await engine.stop();
    engine = createEngine({ schema: sharekitSchema, permissions: sharekitPermissions, database: pool });
    const route = clientdbHandler(engine, { session: () => ({ viewer: ids.carol }) });
    const firstBootstrap = async () => {
      const lines = (await (await route.GET(new Request("http://app.test/api/sync/bootstrap"))).text()).trim().split("\n").map((line) => JSON.parse(line) as { t: string; model?: string; rows?: unknown[][] });
      return (model: string) => lines.flatMap((line) => (line.t === "rows" && line.model === model ? line.rows!.map((row) => row[0]) : []));
    };

    const membership = (await prisma.teamMember.create({ data: { teamId: team1, userId: ids.carol } })).id;
    let rows = await firstBootstrap();
    expect(rows("teamMember")).toContain(membership);
    expect(rows("team").sort()).toEqual([team1, team2].sort());
    expect(rows("teamInvite")).toEqual([]);

    await prisma.teamMember.update({ where: { id: membership }, data: { role: "ADMIN" } });
    rows = await firstBootstrap();
    expect(rows("teamInvite")).toEqual([invite]);

    await prisma.teamMember.delete({ where: { id: membership } });
    rows = await firstBootstrap();
    expect(rows("teamMember")).not.toContain(membership);
    expect(rows("team")).toEqual([team2]);
    expect(rows("teamInvite")).toEqual([]);
  });

  it("leaves the database exactly as schema.prisma describes it (no drift) and re-runs migrate as a no-op", async () => {
    const drift = await prismaCli(["migrate", "diff", "--from-config-datasource", "--to-schema", "schema.prisma", "--exit-code", "--config", "prisma.config.ts"], url);
    expect(drift.stdout).toContain("No difference detected");
    expect(drift.code).toBe(0);
    const again = await engine.migrate();
    expect(again.rerouted).toEqual([]);
    expect(again.reconciled).toEqual({});
  });
});

async function vi_waitFor(check: () => boolean, timeout = 5000) {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > timeout) throw new Error("condition not met in time");
    await new Promise((r) => setTimeout(r, 20));
  }
}
