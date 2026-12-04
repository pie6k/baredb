#!/usr/bin/env node
// Real Prisma projects (`yarn test:prisma-fixtures [prisma5] [prisma6] [prisma7]`): each fixture is a small app installed
// from npm as a user would, with the @clientdb packages packed from this checkout. It runs the documented setup:
// `prisma generate` (clientdb's generator), `prisma db push`, `npx clientdb migrate --dry-run` and `setup` on an engine module that uses
// tsconfig path aliases and extensionless imports, then a smoke script that writes through Prisma Client and a
// client, and `clientdb migrate`. Needs CLIENTDB_TEST_PG (a Postgres URL with CREATE DATABASE rights) and network access to npm.
import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "../../..");
const PACKAGES = ["schema", "core", "client", "server", "prisma"];
const pgUrl = process.env.CLIENTDB_TEST_PG;
if (!pgUrl) throw new Error("Set CLIENTDB_TEST_PG");
const fixtures = process.argv.slice(2).length ? process.argv.slice(2) : ["prisma5", "prisma6", "prisma7"];
const keep = process.env.KEEP_FIXTURES === "1";

const run = (command, args, options = {}) => {
  console.log(`$ ${command} ${args.join(" ")}${options.cwd ? `   (in ${options.cwd})` : ""}`);
  execFileSync(command, args, { stdio: "inherit", ...options });
};

const work = mkdtempSync(join(tmpdir(), "clientdb-fixtures-"));
const tarballs = join(work, "tarballs");
run("yarn", ["build"], { cwd: root });
for (const name of PACKAGES) run("yarn", ["workspace", `@clientdb/${name}`, "pack", "--out", join(tarballs, `clientdb-${name}.tgz`)], { cwd: root });

const failures = [];
for (const fixture of fixtures) {
  const project = join(work, fixture);
  try {
    cpSync(join(here, "shared"), project, { recursive: true });
    cpSync(join(here, fixture), project, { recursive: true });
    const schema = readFileSync(join(project, "prisma/datasource.prisma"), "utf8") + "\n" + readFileSync(join(project, "models.prisma"), "utf8");
    writeFileSync(join(project, "prisma/schema.prisma"), schema);
    rmSync(join(project, "prisma/datasource.prisma"));
    rmSync(join(project, "models.prisma"));

    const manifest = JSON.parse(readFileSync(join(project, "package.json"), "utf8"));
    const local = Object.fromEntries(PACKAGES.map((name) => [`@clientdb/${name}`, `file:${join(tarballs, `clientdb-${name}.tgz`)}`]));
    manifest.dependencies = { ...manifest.dependencies, ...local };
    manifest.overrides = local;
    writeFileSync(join(project, "package.json"), JSON.stringify(manifest, null, 2));

    const database = `clientdb_fixture_${fixture}_${Math.random().toString(36).slice(2, 8)}`;
    const admin = new pg.Client({ connectionString: pgUrl });
    await admin.connect();
    await admin.query(`CREATE DATABASE ${database}`);
    await admin.end();
    const url = new URL(pgUrl);
    url.pathname = `/${database}`;
    // As in a Prisma app: the database URL lives in .env, which the Prisma CLI and `clientdb` read themselves.
    writeFileSync(join(project, ".env"), `DATABASE_URL="${url}"\n`);
    const env = { ...process.env };
    delete env.DATABASE_URL;
    delete env.DIRECT_URL;
    const inProject = { cwd: project, env };
    // Prisma 7's config reads the environment, not .env (apps add `import "dotenv/config"`).
    const prismaEnv = fixture === "prisma7" ? { cwd: project, env: { ...env, DATABASE_URL: String(url) } } : inProject;

    run("npm", ["install", "--no-audit", "--no-fund", "--loglevel=error"], inProject);
    // @clientdb/prisma brings none of Prisma's packages: the app's own Prisma version is the only one installed.
    const clientdbPrisma = JSON.parse(readFileSync(join(project, "node_modules/@clientdb/prisma/package.json"), "utf8"));
    const prismaDependencies = Object.keys(clientdbPrisma.dependencies ?? {}).filter((name) => name === "prisma" || name.startsWith("@prisma/"));
    if (prismaDependencies.length) throw new Error(`@clientdb/prisma depends on ${prismaDependencies.join(", ")}`);
    if (readdirSync(join(project, "node_modules/@prisma")).includes("generator-helper")) throw new Error("@prisma/generator-helper is installed");
    run("npx", ["prisma", "generate"], prismaEnv);
    run("npx", ["prisma", "db", "push", ...(fixture === "prisma7" ? [] : ["--skip-generate"])], prismaEnv);
    run("npx", ["clientdb", "migrate", "src/sync/engine.ts", "--dry-run"], inProject);
    run("npx", ["clientdb", "setup", "src/sync/engine.ts"], inProject);
    run("npx", ["tsx", "--env-file=.env", "src/smoke.ts"], inProject);
    run("npx", ["clientdb", "migrate", "src/sync/engine.ts"], inProject);
    console.log(`fixture ${fixture}: ok`);
  } catch (error) {
    console.error(`fixture ${fixture}: FAILED: ${error.message}`);
    failures.push(fixture);
  }
}
if (keep) console.log(`kept ${work}`);
else rmSync(work, { recursive: true, force: true });
if (failures.length) {
  console.error(`failed: ${failures.join(", ")}`);
  process.exit(1);
}
