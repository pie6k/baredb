import pg from "pg";
import { afterEach, expect, it } from "vitest";
import { issuesSchema } from "@clientdb/fixtures";
import { testEngine, type TestEngine } from "@clientdb/server/testing";
import { issuesPermissions } from "./issuesPermissions";
import type { ModelPermissions } from "@clientdb/server";
import { describePg, PG_URL } from "./pg";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function freshDatabase(): Promise<string> {
  const name = `clientdb_te_${Math.random().toString(36).slice(2, 10)}`;
  const admin = new pg.Client({ connectionString: PG_URL });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${name}`);
  await admin.end();
  cleanups.push(async () => {
    const cleanup = new pg.Client({ connectionString: PG_URL });
    await cleanup.connect();
    await cleanup.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
    await cleanup.end();
  });
  const url = new URL(PG_URL!);
  url.pathname = `/${name}`;
  return url.toString();
}

describePg("testEngine", () => {
  it("migrates, starts, isolates a tenant, and resolves writes after clients received them", async () => {
    const database = await freshDatabase();
    const testing: TestEngine<typeof issuesSchema> = await testEngine({ schema: issuesSchema, permissions: issuesPermissions, database });
    cleanups.push(() => testing.close());
    const alice = await testing.system.user.create({ name: "Alice" });
    const bob = await testing.system.user.create({ name: "Bob" });
    const team = await testing.system.team.create({ name: "Core" });
    await testing.system.teamMember.create({ id: "member-alice", userId: alice.id, teamId: team.id, role: "admin" });
    await testing.system.teamMember.create({ id: "member-bob", userId: bob.id, teamId: team.id, role: "member" });
    await testing.system.issue.create({ teamId: team.id, title: "Visible" });
    await testing.system.issue.create({ teamId: team.id, title: "Hidden", hidden: true });

    const bobClient = await testing.connect(bob.id);
    expect(bobClient.db.issue.count).toBe(1);
    await testing.system.teamMember.update("member-bob", { role: "admin" });
    expect(bobClient.db.issue.count).toBe(2);
    expect(testing.tenant).toMatch(/^test-/);

    // Another test on the same database gets its own tenant.
    const other = await testEngine({ schema: issuesSchema, permissions: issuesPermissions, database });
    cleanups.push(() => other.close());
    expect(other.tenant).not.toBe(testing.tenant);
  });
});

it("in development, reuses one engine per database across hot reloads and replaces it when the rules change", async () => {
  const { createEngine, defineModelRules, definePermissions, defineRule } = await import("@clientdb/server");
  const previous = process.env.NODE_ENV;
  (process.env as Record<string, string | undefined>).NODE_ENV = "development";
  try {
    const database = "postgres://dev-cache.invalid/app";
    const first = createEngine({ schema: issuesSchema, permissions: issuesPermissions, database });
    expect(createEngine({ schema: issuesSchema, permissions: issuesPermissions, database })).toBe(first);
    const changed = definePermissions(issuesSchema, [defineModelRules(issuesSchema, "user", { read: (user, $) => user.id.is($.viewer.id) })], { strict: false });
    const second = createEngine({ schema: issuesSchema, permissions: changed, database });
    expect(second).not.toBe(first);

    // Write rules, update groups, enforce and validate count too, not only read rules.
    const read = defineRule(issuesSchema, "user", (user, $) => user.id.is($.viewer.id));
    const userPermissions = (rules: Omit<ModelPermissions<typeof issuesSchema, "user">, "read">) =>
      definePermissions(issuesSchema, [defineModelRules(issuesSchema, "user", { read, ...rules })], { strict: false });
    const variants = [
      userPermissions({ update: { when: read, fields: ["name"] } }),
      userPermissions({ update: [{ when: read, fields: ["name"] }, { when: (_user, $) => $.authenticated, fields: ["name"] }] }),
      userPermissions({ create: { when: (_user, $) => $.authenticated, enforce: ($) => ({ id: $.viewer.id }) } }),
      userPermissions({ validate: () => null }),
    ];
    let previousEngine = second;
    for (const permissions of variants) {
      const next = createEngine({ schema: issuesSchema, permissions, database });
      expect(next).not.toBe(previousEngine);
      expect(createEngine({ schema: issuesSchema, permissions, database })).toBe(next);
      previousEngine = next;
    }
    const withSetting = createEngine({ schema: issuesSchema, permissions: variants[3]!, database, cascadeRowLimit: 10 });
    expect(withSetting).not.toBe(previousEngine);
  } finally {
    (process.env as Record<string, string | undefined>).NODE_ENV = previous;
  }
});
