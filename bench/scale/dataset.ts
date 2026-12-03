import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { createEngine } from "@clientdb/server";
import { scalePermissions } from "./app";

/**
 * The benchmark's data: `users` users, `teams` teams with `issuesPerTeam` issues of `commentsPerIssue` comments
 * each. Only the first `activeTeams` teams have members: user n belongs to teams n mod activeTeams and
 * (n + activeTeams / 2) mod activeTeams, so each active team has about 2 × users / activeTeams members and every
 * viewer reads two teams. The other teams only make the tables bigger.
 */
export interface Dataset {
  readonly users: number;
  readonly activeTeams: number;
  readonly teams: number;
  readonly issuesPerTeam: number;
  readonly commentsPerIssue: number;
}

export const userId = (index: number) => `u${index}`;
export const teamId = (index: number) => `t${index}`;
export const issueId = (team: number, number: number) => `i${team}_${number}`;

/** The teams user `index` belongs to. */
export function teamsOf(dataset: Dataset, index: number): number[] {
  const first = index % dataset.activeTeams;
  if (dataset.activeTeams < 2) return [first];
  const second = (index + Math.floor(dataset.activeTeams / 2)) % dataset.activeTeams;
  return second === first ? [first] : [first, second];
}

/** A member of team `team` (an active one): its admin, user `team`. */
export const memberOf = (team: number) => userId(team);

export function rowCount(dataset: Dataset) {
  const issues = dataset.teams * dataset.issuesPerTeam;
  const comments = issues * dataset.commentsPerIssue;
  const memberships = dataset.users * (dataset.activeTeams < 2 ? 1 : 2);
  return { users: dataset.users, teams: dataset.teams, memberships, issues, comments, total: dataset.users + dataset.teams + memberships + issues + comments };
}

/** Rows one viewer reads: its two teams, their members' memberships and users, issues and comments. */
export function rowsPerViewer(dataset: Dataset) {
  const teams = Math.min(2, dataset.activeTeams);
  const membersPerTeam = Math.round((dataset.users * teams) / dataset.activeTeams);
  return teams * (1 + membersPerTeam * 2 + dataset.issuesPerTeam * (1 + dataset.commentsPerIssue));
}

const HERE = fileURLToPath(new URL(".", import.meta.url));
const PRISMA_CLI = createRequire(new URL("../../packages/prisma/package.json", import.meta.url)).resolve("prisma/build/index.js");

export function databaseUrl(base: string, name: string): string {
  const url = new URL(base);
  url.pathname = `/${name}`;
  return url.toString();
}

function templateName(dataset: Dataset): string {
  return `clientdb_scale_tpl_${dataset.users}_${dataset.activeTeams}_${dataset.teams}_${dataset.issuesPerTeam}_${dataset.commentsPerIssue}`;
}

async function withAdmin<T>(base: string, fn: (admin: pg.Client) => Promise<T>): Promise<T> {
  const admin = new pg.Client({ connectionString: base });
  await admin.connect();
  try {
    return await fn(admin);
  } finally {
    await admin.end();
  }
}

export interface PreparedDatabase {
  readonly name: string;
  readonly url: string;
  /** How the template was built, when this run built it. */
  readonly seeded: { seedMs: number; adoptMs: number; rows: number } | null;
  readonly sizeBytes: number;
  drop(): Promise<void>;
}

/**
 * A fresh copy of the dataset's database: schema from `prisma migrate diff`, rows inserted in SQL before the
 * capture triggers exist, then adopted by `engine.migrate()` (routing metadata for every row). The seeded
 * database is kept as a template, so later runs only copy it (and install the current capture triggers).
 */
/** Templates seeded again in this process: `RESEED=1` seeds each once per run, not once per suite. */
const reseeded = new Set<string>();

export async function prepareDatabase(base: string, dataset: Dataset, log: (message: string) => void): Promise<PreparedDatabase> {
  const template = templateName(dataset);
  const exists = await withAdmin(base, async (admin) => (await admin.query(`SELECT 1 FROM pg_database WHERE datname = $1`, [template])).rowCount === 1);
  let seeded: PreparedDatabase["seeded"] = null;
  if (!exists || (process.env.RESEED === "1" && !reseeded.has(template))) {
    seeded = await seedTemplate(base, dataset, template, log);
    reseeded.add(template);
  }
  const name = `clientdb_scale_run_${Date.now()}`;
  await withAdmin(base, (admin) => admin.query(`CREATE DATABASE ${name} TEMPLATE ${template}`));
  const url = databaseUrl(base, name);
  // The template keeps the triggers of the release that seeded it; runs measure the current ones.
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    await client.query(readFileSync(new URL("./generated/clientdb/triggers.sql", import.meta.url), "utf8"));
  } finally {
    await client.end();
  }
  const sizeBytes = await withAdmin(base, async (admin) => Number((await admin.query(`SELECT pg_database_size($1) AS size`, [name])).rows[0].size));
  return {
    name,
    url,
    seeded,
    sizeBytes,
    drop: () => withAdmin(base, (admin) => admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`)).then(() => {}),
  };
}

async function seedTemplate(base: string, dataset: Dataset, template: string, log: (message: string) => void) {
  if (dataset.activeTeams > dataset.users || dataset.activeTeams > dataset.teams) throw new Error("activeTeams must be at most users and teams");
  const building = `${template}_building`;
  await withAdmin(base, async (admin) => {
    await admin.query(`DROP DATABASE IF EXISTS ${building} WITH (FORCE)`);
    await admin.query(`DROP DATABASE IF EXISTS ${template} WITH (FORCE)`);
    await admin.query(`CREATE DATABASE ${building}`);
  });
  const url = databaseUrl(base, building);
  const ddl = execFileSync(process.execPath, [PRISMA_CLI, "migrate", "diff", "--from-empty", "--to-schema", "schema.prisma", "--script"], {
    cwd: HERE,
    env: { ...process.env, PRISMA_HIDE_UPDATE_MESSAGE: "1" },
  }).toString();
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  const rows = rowCount(dataset);
  const started = performance.now();
  try {
    await client.query(ddl);
    const { users, activeTeams, teams, issuesPerTeam, commentsPerIssue } = dataset;
    log(`seeding ${rows.total.toLocaleString()} rows (${rows.issues.toLocaleString()} issues, ${rows.comments.toLocaleString()} comments)`);
    await client.query(`INSERT INTO "User" (id, name, email, "updatedAt") SELECT 'u' || n, 'User ' || n, 'u' || n || '@example.com', now() FROM generate_series(0, ${users - 1}) n`);
    await client.query(`INSERT INTO "Team" (id, key, name, "updatedAt") SELECT 't' || n, 'T' || n, 'Team ' || n, now() FROM generate_series(0, ${teams - 1}) n`);
    await client.query(
      `INSERT INTO "TeamMember" (id, "teamId", "userId", role) SELECT 'm' || n || 'a', 't' || (n % ${activeTeams}), 'u' || n, (CASE WHEN n < ${activeTeams} THEN 'ADMIN' ELSE 'MEMBER' END)::"TeamRole" FROM generate_series(0, ${users - 1}) n`,
    );
    if (activeTeams >= 2) {
      await client.query(
        `INSERT INTO "TeamMember" (id, "teamId", "userId", role) SELECT 'm' || n || 'b', 't' || ((n + ${Math.floor(activeTeams / 2)}) % ${activeTeams}), 'u' || n, 'MEMBER' FROM generate_series(0, ${users - 1}) n
         WHERE (n + ${Math.floor(activeTeams / 2)}) % ${activeTeams} <> n % ${activeTeams}`,
      );
    }
    // In slices, so a 10M-row seed doesn't hold one huge transaction's worth of WAL.
    const slice = Math.max(1, Math.floor(200_000 / issuesPerTeam));
    for (let first = 0; first < teams; first += slice) {
      const last = Math.min(teams, first + slice) - 1;
      await client.query(
        `INSERT INTO "Issue" (id, "teamId", number, title, status, priority, "creatorId", "updatedAt")
         SELECT 'i' || t || '_' || k, 't' || t, k, 'Issue ' || k || ' of team ' || t, (ARRAY['BACKLOG','TODO','IN_PROGRESS','DONE','CANCELED'])[1 + k % 5]::"IssueStatus", k % 4, 'u' || (t % ${activeTeams}), now()
         FROM generate_series(${first}, ${last}) t, generate_series(1, ${issuesPerTeam}) k`,
      );
      if (commentsPerIssue > 0) {
        await client.query(
          `INSERT INTO "Comment" (id, "issueId", "authorId", body, "updatedAt")
           SELECT 'c' || t || '_' || k || '_' || j, 'i' || t || '_' || k, 'u' || (t % ${activeTeams}), 'Comment ' || j || ' on issue ' || k, now()
           FROM generate_series(${first}, ${last}) t, generate_series(1, ${issuesPerTeam}) k, generate_series(1, ${commentsPerIssue}) j`,
        );
      }
    }
    await client.query(readFileSync(new URL("./generated/clientdb/triggers.sql", import.meta.url), "utf8"));
  } finally {
    await client.end();
  }
  const seedMs = performance.now() - started;
  log(`seeded in ${(seedMs / 1000).toFixed(1)} s; adopting (engine.migrate())`);
  const pool = new pg.Pool({ connectionString: url, max: 4 });
  const engine = createEngine({ permissions: scalePermissions, database: pool });
  const adoptStarted = performance.now();
  await engine.migrate();
  const adoptMs = performance.now() - adoptStarted;
  await engine.close();
  await pool.end();
  log(`adopted in ${(adoptMs / 1000).toFixed(1)} s (${Math.round(rows.total / (adoptMs / 1000)).toLocaleString()} rows/s)`);
  await withAdmin(url, (admin) => admin.query(`VACUUM ANALYZE`));
  await withAdmin(base, (admin) => admin.query(`ALTER DATABASE ${building} RENAME TO ${template}`));
  return { seedMs, adoptMs, rows: rows.total };
}
